/**
 * Live connection/traffic snapshot store (stage 5, HYPE-86).
 *
 * A poller per online server pulls Clash API /connections via the SSH
 * tunnel (plain JSON REST, ~1s cadence; the WS stream only adds push
 * semantics, the JSON body is identical). From consecutive snapshots it
 * derives:
 *   - per-connection upload/download deltas -> per-source-IP up/down rate
 *   - device registry persistence (devices table: first/last seen)
 *
 * Everything lives in memory; only the devices table is persistent.
 */
import { getDb } from "../db";
import { devices, servers } from "../db/schema";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { tunnelState } from "./tunnel";

// ---------- Clash API /connections types (subset we consume) -----------------

export type ClashConn = {
  id: string;
  metadata: {
    network: string;
    type: string;
    sourceIP: string;
    sourcePort: string;
    destinationIP?: string;
    destinationPort?: string;
    host?: string;
    /** Client process name (sing-box find_process: e.g. "chrome.exe"). */
    process?: string;
    /** Full client process path (sing-box find_process). */
    processPath?: string;
  };
  upload: number;
  download: number;
  start: string;
  chains: string[];
  rule: string;
  rulePayload?: string;
};

export type ClashConnectionsReply = {
  downloadTotal: number;
  uploadTotal: number;
  connections: ClashConn[] | null;
  memory?: number;
};

// ---------- derived live view -------------------------------------------------

export type LiveDevice = {
  ip: string;
  online: boolean;
  lastSeen: string | null;
  activeConns: number;
  /** Summed across the device's active connections, bytes/sec. */
  upBps: number;
  downBps: number;
};

export type LiveConnection = {
  id: string;
  source: string;
  /** Client process name when known (local Clash API reports it). */
  process: string | null;
  dest: string;
  network: string;
  inboundTag: string;
  chains: string[];
  upBps: number;
  downBps: number;
  /** Cumulative bytes on this connection (lifetime). */
  upTotal: number;
  downTotal: number;
  start: string;
  /** HYPE-105: destination hostname (SNI/host) when known. */
  destHost: string | null;
};

export type ServerLiveSnapshot = {
  serverId: string;
  fetchedAt: string;
  /** Aggregate up/down rates across all active connections. */
  upBps: number;
  downBps: number;
  /** Cumulative instance counters from the Clash API (since instance start). */
  downloadTotal: number;
  uploadTotal: number;
  devices: LiveDevice[];
  connections: LiveConnection[];
};

const ONLINE_WINDOW_MS = 3 * 60 * 1000;

type PrevConn = { up: number; down: number; seen: string };

type ServerPollState = {
  prev: Map<string, PrevConn>;
  snapshot: ServerLiveSnapshot | null;
  lastPollError: string | null;
  lastPollAt: string | null;
  lastOkAt: string | null;
};

/** serverId -> poll state. One poller per online server. */
const pollers = new Map<string, ServerPollState>();

/** serverId -> scheduled timer handle of the current poll loop. */
const pollerTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Monotonic generation counter for poll loops (HYPE-111). startPoller
 * assigns one per loop; stopPoller drops the entry. An async tick captures
 * its generation at start and re-checks after every await: a tick whose
 * fetcher was in flight while stopPoller ran sees a mismatch and bails out
 * instead of resurrecting the loop. (The old code rescheduled from the
 * stale tick, so "stopped" pollers kept running — in tests they leaked
 * across file windows and flipped local-live's idle-case freshness
 * assertions.)
 */
const pollerGens = new Map<string, number>();
let nextPollerGen = 1;

/** serverId -> in-flight /connections fetch promise (dedup). */
const inflight = new Map<string, Promise<ClashConnectionsReply | null>>();

/** Per-server callback fired after every successful ingest (WS fan-out). */
const ingestHooks = new Map<string, (serverId: string) => void>();

export function setIngestHook(serverId: string, fn: (serverId: string) => void): void {
  ingestHooks.set(serverId, fn);
}

function getPollState(serverId: string): ServerPollState {
  let s = pollers.get(serverId);
  if (!s) {
    s = { prev: new Map(), snapshot: null, lastPollError: null, lastPollAt: null, lastOkAt: null };
    pollers.set(serverId, s);
  }
  return s;
}

function nowIso(): string {
  return new Date().toISOString();
}

function normIp(ip: string): string {
  // Clash reports IPv6-mapped IPv4 as ::ffff:1.2.3.4 — show plain IPv4.
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

function destOf(meta: ClashConn["metadata"]): string {
  if (meta.host) return `${meta.host}:${meta.destinationPort ?? ""}`;
  return `${meta.destinationIP ?? "?"}:${meta.destinationPort ?? ""}`;
}

/**
 * Compute the next live snapshot from a fresh /connections reply.
 * Also updates the devices table (registry part only: first/last seen).
 */
export function ingestConnections(
  serverId: string,
  reply: ClashConnectionsReply,
): ServerLiveSnapshot {
  const s = getPollState(serverId);
  const now = Date.now();
  const nowStr = nowIso();
  const conns = reply.connections ?? [];

  // Per-source aggregation
  const devAgg = new Map<string, { conns: number; upBps: number; downBps: number; lastSeen: string }>();
  const connViews: LiveConnection[] = [];
  const seenNow = new Set<string>();

  let totalUp = 0;
  let totalDown = 0;

  for (const c of conns) {
    const prev = s.prev.get(c.id);
    const dt = prev ? (now - new Date(prev.seen).getTime()) / 1000 : 0;
    const upBps = prev && dt > 0 ? Math.max(0, (c.upload - prev.up) / dt) : 0;
    const downBps = prev && dt > 0 ? Math.max(0, (c.download - prev.down) / dt) : 0;

    const src = normIp(c.metadata.sourceIP);
    // sing-box find_process fills processPath (full path); fall back to
    // process and reduce both to the bare file name.
    const rawProc = c.metadata.processPath || c.metadata.process || "";
    const proc = rawProc.split(/[\\/]/).pop()?.trim() || null;
    const view: LiveConnection = {
      id: c.id,
      source: src,
      process: proc,
      dest: destOf(c.metadata),
      network: c.metadata.network,
      inboundTag: c.metadata.type === "inner" ? c.rule : (c.chains[0] ?? ""),
      chains: c.chains,
      upBps: Math.round(upBps),
      downBps: Math.round(downBps),
      upTotal: c.upload,
      downTotal: c.download,
      start: c.start,
      // HYPE-105: hostname (SNI/host) for the insights view; the client
      // process name was already reduced above (processPath wins).
      destHost: c.metadata.host || null,
    };
    connViews.push(view);
    seenNow.add(c.id);

    let d = devAgg.get(src);
    if (!d) {
      d = { conns: 0, upBps: 0, downBps: 0, lastSeen: c.start };
      devAgg.set(src, d);
    }
    d.conns += 1;
    d.upBps += upBps;
    d.downBps += downBps;
    if (c.start > d.lastSeen) d.lastSeen = c.start;

    totalUp += upBps;
    totalDown += downBps;
  }

  const cutoff = now - ONLINE_WINDOW_MS;
  for (const [ip, info] of devAgg) {
    if (new Date(info.lastSeen).getTime() < cutoff) {
      devAgg.delete(ip);
    }
  }
  // Offline devices from the previous snapshot stay visible (greyed) until
  // their lastSeen is older than the window, so we merge: aggregated live
  // devices + persisted last_seen from the devices table.
  const db = getDb();
  const persisted = db.select().from(devices).where(eq(devices.serverId, serverId)).all();
  for (const row of persisted) {
    if (!devAgg.has(row.ip) && row.lastSeenAt && new Date(row.lastSeenAt).getTime() >= cutoff) {
      devAgg.set(row.ip, { conns: 0, upBps: 0, downBps: 0, lastSeen: row.lastSeenAt });
    }
  }

  // Upsert registry rows (first_seen immutable, last_seen bumped).
  const existingRows = db.select().from(devices).where(eq(devices.serverId, serverId)).all();
  const byIp = new Map(existingRows.map((r) => [r.ip, r]));
  for (const [ip, info] of devAgg) {
    const row = byIp.get(ip);
    if (!row) {
      db.insert(devices)
        .values({ id: randomUUID(), serverId, ip, firstSeenAt: nowStr, lastSeenAt: info.lastSeen })
        .run();
    } else if (info.conns > 0 && info.lastSeen > row.lastSeenAt) {
      db.update(devices)
        .set({ lastSeenAt: info.lastSeen, updatedAt: nowStr })
        .where(eq(devices.id, row.id))
        .run();
    }
  }

  // Prune per-connection history for closed connections (keep 2 polls).
  for (const id of [...s.prev.keys()]) {
    if (!seenNow.has(id)) s.prev.delete(id);
  }

  const devicesLive: LiveDevice[] = [...devAgg.entries()]
    .map(([ip, d]) => ({
      ip,
      online: new Date(d.lastSeen).getTime() >= now - ONLINE_WINDOW_MS && d.conns > 0,
      lastSeen: d.lastSeen,
      activeConns: d.conns,
      upBps: Math.round(d.upBps),
      downBps: Math.round(d.downBps),
    }))
    .sort((a, b) => b.upBps + b.downBps - (a.upBps + a.downBps));

  const snapshot: ServerLiveSnapshot = {
    serverId,
    fetchedAt: nowStr,
    upBps: Math.round(totalUp),
    downBps: Math.round(totalDown),
    downloadTotal: reply.downloadTotal ?? 0,
    uploadTotal: reply.uploadTotal ?? 0,
    devices: devicesLive,
    connections: connViews.sort((a, b) => b.upBps + b.downBps - (a.upBps + a.downBps)),
  };
  s.snapshot = snapshot;
  s.lastPollAt = nowStr;
  s.lastOkAt = nowStr;
  s.lastPollError = null;

  // Remember current counters for the next delta (per server).
  for (const c of conns) {
    s.prev.set(c.id, { up: c.upload, down: c.download, seen: nowStr });
  }
  return snapshot;
}

/** Record a poll failure (tunnel down, Clash API unreachable...). */
export function recordPollError(serverId: string, error: string): void {
  const s = getPollState(serverId);
  s.lastPollError = error;
  s.lastPollAt = nowIso();
}

/** In-memory live snapshot (may be null before the first successful poll). */
export function liveSnapshot(serverId: string): ServerLiveSnapshot | null {
  return pollers.get(serverId)?.snapshot ?? null;
}

export function pollStatus(serverId: string): { lastPollAt: string | null; lastOkAt: string | null; lastPollError: string | null } {
  const s = pollers.get(serverId);
  return {
    lastPollAt: s?.lastPollAt ?? null,
    lastOkAt: s?.lastOkAt ?? null,
    lastPollError: s?.lastPollError ?? null,
  };
}

export type ConnectionsFetcher = (serverId: string) => Promise<ClashConnectionsReply | null>;

/**
 * Poller loop for one server: fetch /connections through the tunnel,
 * ingest, then re-schedule while the tunnel stays connected.
 */
export function startPoller(
  serverId: string,
  intervalMs: number,
  fetcher: ConnectionsFetcher,
): void {
  if (pollerTimers.has(serverId)) return;
  const gen = nextPollerGen++;
  pollerGens.set(serverId, gen);
  const tick = async () => {
    if (pollerGens.get(serverId) !== gen) return; // stopped before this tick ran
    pollerTimers.delete(serverId);
    // Local instances have no SSH tunnel: their Clash API is loopback TCP on
    // this host (tunnelSocket handles the direct branch). Remote servers are
    // only polled while their SSH tunnel is connected. (HYPE-99: no local
    // process-state gate here — request paths decide freshness; the loop
    // itself just keeps resuming so it recovers automatically.)
    const st = tunnelState(serverId);
    const connected = st?.status === "connected";
    if (!connected && !isLocalServer(serverId)) {
      // tunnel down: keep the loop alive so it resumes when the tunnel does
      schedule(serverId, intervalMs, tick);
      return;
    }
    try {
      const reply = await fetcher(serverId);
      // A stopPoller()/restart during the fetch makes this tick stale:
      // drop the result instead of ingesting or resurrecting the loop.
      if (pollerGens.get(serverId) !== gen) return;
      if (reply) {
        ingestConnections(serverId, reply);
        ingestHooks.get(serverId)?.(serverId);
      }
    } catch (e) {
      if (pollerGens.get(serverId) !== gen) return;
      recordPollError(serverId, (e as Error).message);
    }
    schedule(serverId, intervalMs, tick);
  };
  const schedule = (sid: string, ms: number, fn: () => void) => {
    // Never resurrect a stopped loop (HYPE-111): a stale tick must not
    // re-arm a timer once stopPoller has dropped this generation.
    if (pollerGens.get(sid) !== gen) return;
    pollerTimers.set(sid, setTimeout(fn, ms));
  };
  schedule(serverId, 0, tick);
}

/** True when serverId is the panel-managed local sing-box instance. */
function isLocalServer(serverId: string): boolean {
  try {
    const [row] = getDb()
      .select({ type: servers.type })
      .from(servers)
      .where(eq(servers.id, serverId))
      .all();
    return row?.type === "local";
  } catch {
    return false;
  }
}

export function stopPoller(serverId: string): void {
  const timer = pollerTimers.get(serverId);
  if (timer) {
    clearTimeout(timer);
    pollerTimers.delete(serverId);
  }
  // Invalidate in-flight ticks of this loop: without dropping the generation
  // a tick that was awaiting its fetcher would reschedule after the stop and
  // the poller would keep running (HYPE-111).
  pollerGens.delete(serverId);
  pollers.delete(serverId);
  inflight.delete(serverId);
}

export { inflight };

/**
 * Test-only full teardown of the live-poller module state (HYPE-111).
 *
 * bun test executes every file in one process, so the module-level Maps
 * here are shared across suites: a poller left running by one file keeps
 * ingesting snapshots into other files' execution windows (its timers
 * outlive the file's own tests). Suites that need a pristine state —
 * e.g. local-live's idle case requires NO snapshot for the local server —
 * call this from beforeAll. In-flight ticks that resume afterwards find
 * their generation gone and bail out without ingesting or rescheduling.
 */
export function resetLiveStateForTests(): void {
  stopLocalPollerSweep();
  for (const id of new Set([
    ...pollerTimers.keys(),
    ...pollerGens.keys(),
    ...pollers.keys(),
  ])) {
    stopPoller(id);
  }
  sweepPollMs = 1_000;
  sweepFetcher = null;
  onPollerStart = null;
  ingestHooks.clear();
}

// ---------- local poller sweep (HYPE-105) -------------------------------------

const SWEEP_INTERVAL_MS = Number(process.env.TOTORO_LIVE_SWEEP_MS ?? 10_000);

let sweepTimer: ReturnType<typeof setInterval> | null = null;
let sweepPollMs = 1_000;
let sweepFetcher: ConnectionsFetcher | null = null;
let onPollerStart: ((serverId: string) => void) | null = null;

/**
 * Keep one live poller running for every type='local' server (their Clash
 * API is reachable on this host's loopback without a tunnel). SSH servers
 * keep the request-driven startPoller via the tunnel/ensure endpoint.
 */
export function sweepLocalPollers(): void {
  if (!sweepFetcher) return;
  const rows = getDb().select().from(servers).all();
  const wanted = rows.filter((r) => r.type === "local").map((r) => r.id);
  for (const id of wanted) {
    if (!pollerTimers.has(id)) {
      startPoller(id, sweepPollMs, sweepFetcher);
      onPollerStart?.(id);
    }
  }
  for (const id of [...new Set(rows.map((r) => r.id))]) {
    if (!wanted.includes(id) && pollerTimers.has(id) && !tunnelState(id)) stopPoller(id);
  }
}

/**
 * Start the periodic local-poller sweep (idempotent, called from bootstrap).
 * pollMs/fetcher mirror the SSH path's poll cadence and Clash API client.
 */
export function startLocalPollerSweep(
  pollMs: number,
  fetcher: ConnectionsFetcher,
  onNewPoller?: (serverId: string) => void,
  sweepMs = SWEEP_INTERVAL_MS,
): void {
  sweepPollMs = pollMs;
  sweepFetcher = fetcher;
  onPollerStart = onNewPoller ?? null;
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    try {
      sweepLocalPollers();
    } catch (e) {
      console.error("[live-sweep] failed:", (e as Error).message);
    }
  }, sweepMs);
  sweepTimer.unref?.();
  // first sweep immediately so the local instance is being polled before
  // the first pageview
  try {
    sweepLocalPollers();
  } catch {
    /* db not ready — the interval retries */
  }
}

export function stopLocalPollerSweep(): void {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
}
