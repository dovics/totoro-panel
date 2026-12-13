/**
 * Log ingestion (stage 7, HYPE-88).
 *
 * A log collector per online server consumes sing-box's Clash API
 * `GET /logs?level=<level>` stream through the existing SSH tunnel —
 * the Clash API emits an endless HTTP stream with one JSON object
 * {"type":"<level>","payload":"..."} per log line.
 *
 * Design mirrors the connections poller (lib/live.ts): each line is
 * parsed, persisted (lib/logstore.ts: rolling file + server_logs row)
 * and fanned out to subscribed panel WS clients immediately, so new
 * entries reach the realtime tail well under a second.
 *
 * The collector auto-restarts after stream errors (tunnel blips) with
 * capped backoff and follows the log level configured per server.
 */
import { parseClashLog, tunnelSocket } from "./clash-logs";
import { appendLog, getLogLevel, pruneLogs, type LogEntry } from "./logstore";
import { fanoutLog, type WsLike } from "./loghub";

export type CollectorState = {
  serverId: string;
  running: boolean;
  /** 'connected' while the /logs stream is open. */
  status: "idle" | "connecting" | "connected" | "error";
  level: string;
  linesReceived: number;
  lastError: string | null;
  startedAt: string | null;
  lastLineAt: string | null;
};

const RESTART_MIN_MS = 1_000;
const RESTART_MAX_MS = 30_000;
/** Resync the stream if nothing (headers included) arrives for a while. */
const IDLE_RESYNC_MS = 120_000;

type CollectorInternal = CollectorState & {
  gen: number;
  attempts: number;
  stopped: boolean;
};

const collectors = new Map<string, CollectorInternal>();

export function collectorState(serverId: string): CollectorState | null {
  const c = collectors.get(serverId);
  if (!c) return null;
  const { gen, attempts, stopped, ...rest } = c;
  return { ...rest };
}

export function allCollectorStates(): CollectorState[] {
  return [...collectors.keys()]
    .map(collectorState)
    .filter((s): s is CollectorState => !!s);
}

function stateOf(serverId: string): CollectorInternal {
  let c = collectors.get(serverId);
  if (!c) {
    c = {
      serverId,
      running: false,
      status: "idle",
      level: getLogLevel(serverId),
      linesReceived: 0,
      lastError: null,
      startedAt: null,
      lastLineAt: null,
      gen: 0,
      attempts: 0,
      stopped: false,
    };
    collectors.set(serverId, c);
  }
  return c;
}

/**
 * Open one /logs stream and pump entries into `onLine` until the stream
 * ends. Resolves when the stream closes / errors / idles out.
 */
function runStream(serverId: string, onLine: (entry: LogEntry) => void): Promise<void> {
  return new Promise((resolve) => {
    let sock: import("node:net").Socket | null = null;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      try { sock?.destroy(); } catch { /* ignore */ }
      resolve();
    };
    const idleTimer = setTimeout(settle, IDLE_RESYNC_MS);
    const bumpIdle = () => clearTimeout(idleTimer);

    tunnelSocket(serverId, (s, err) => {
      if (err || !s) {
        stateOf(serverId).lastError = err?.message ?? "监控隧道未连接";
        settle();
        return;
      }
      sock = s;
      const c = stateOf(serverId);
      c.status = "connected";
      c.startedAt = c.startedAt ?? new Date().toISOString();
      c.lastError = null;

      s.write(
        `GET /logs?level=${encodeURIComponent(c.level)} HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: application/json\r\n\r\n`,
      );

      let buf = Buffer.alloc(0);
      let headerDone = false;
      s.on("data", (chunk: Buffer) => {
        bumpIdle();
        buf = Buffer.concat([buf, chunk]);
        if (!headerDone) {
          const headerEnd = buf.indexOf("\r\n\r\n");
          if (headerEnd === -1) return;
          const headerText = buf.subarray(0, headerEnd).toString();
          const status = Number(/^HTTP\/1\.[01] (\d+)/.exec(headerText)?.[1] ?? 0);
          if (status !== 200) {
            c.lastError = `Clash API /logs 返回 HTTP ${status}`;
            settle();
            return;
          }
          buf = buf.subarray(headerEnd + 4);
          headerDone = true;
        }
        // The stream delivers one JSON object per line (chunked transfer);
        // newline splitting covers framed and coalesced TCP arrivals.
        let idx: number;
        while ((idx = buf.indexOf(0x0a)) !== -1) {
          const raw = buf.subarray(0, idx).toString("utf8").replace(/\r$/, "");
          buf = buf.subarray(idx + 1);
          const entry = parseClashLog(raw);
          if (!entry) continue;
          c.linesReceived += 1;
          c.lastLineAt = new Date().toISOString();
          onLine(entry);
        }
      });
      s.on("error", (e) => {
        c.lastError = e.message;
        settle();
      });
      s.on("close", () => settle());
    });
  });
}

/**
 * Collector loop: open the stream, persist + fan out each entry, restart
 * with capped backoff after errors. A stopped collector (or a newer
 * generation after a restart) breaks the loop.
 */
async function collectorLoop(serverId: string, gen: number): Promise<void> {
  const c = stateOf(serverId);
  while (!c.stopped && c.gen === gen) {
    c.level = getLogLevel(serverId);
    c.status = "connecting";
    await runStream(serverId, (entry) => {
      try {
        appendLog(serverId, entry);
      } catch (e) {
        c.lastError = `日志写入失败：${(e as Error).message}`;
      }
      fanoutLog(serverId, entry);
    });
    if (c.stopped || c.gen !== gen) break;
    c.status = "error";
    const delay = Math.min(RESTART_MAX_MS, RESTART_MIN_MS * 2 ** c.attempts);
    c.attempts += 1;
    await new Promise((r) => setTimeout(r, delay));
  }
  if (c.gen === gen) {
    c.running = false;
    c.status = c.stopped ? "idle" : "error";
  }
}

/** Start the collector for one server (idempotent). */
export function startCollector(serverId: string): void {
  const c = stateOf(serverId);
  if (c.running) return;
  c.running = true;
  c.stopped = false;
  c.gen += 1;
  c.attempts = 0;
  c.status = "connecting";
  c.startedAt = new Date().toISOString();
  c.lastError = null;
  void collectorLoop(serverId, c.gen);
}

/** Stop the collector and forget state (server deleted / tunnel stop). */
export function stopCollector(serverId: string): void {
  const c = collectors.get(serverId);
  if (!c) return;
  c.stopped = true;
  c.gen += 1;
  c.running = false;
  c.status = "idle";
  collectors.delete(serverId);
}

/** Restart the collector (after a log level change). */
export function restartCollector(serverId: string): void {
  stopCollector(serverId);
  startCollector(serverId);
}

/** Collector + store status for the API. */
export function logStatus(serverId: string): { collector: CollectorState | null } {
  return { collector: collectorState(serverId) };
}

export { pruneLogs };

/** Test hook: wipe every collector. */
export function stopAllCollectors(): void {
  for (const id of [...collectors.keys()]) stopCollector(id);
}

// re-exported for tests / routes that want the subscriber type
export type { WsLike };
