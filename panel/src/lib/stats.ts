/**
 * Per-user traffic sampler (stage 6, HYPE-87).
 *
 * Polls sing-box's v2ray-api (gRPC StatsService/QueryStats) through the
 * same SSH tunnel used for the Clash API, converts the read-and-reset
 * counters into byte deltas and appends them to the traffic_samples table
 * (atomic UPSERT — restart-safe, never read-modify-write of a computed
 * value).
 *
 * Prerequisite: a sing-box build with `-tags with_v2ray_api` on the
 * server, and the rendered config carrying the v2ray_api block
 * (TOTORO_STATS_MODE=v2ray). The stock release binaries do NOT include
 * the tag; remoteInstall flags that in its result instead of failing.
 *
 * gRPC over h2c: raw HTTP/2 via node:http2 with a custom socket — the
 * tunnel exposes a plain TCP pipe, exactly like the Clash HTTP client.
 */
import http2 from "node:http2";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { getDb } from "../db";
import { servers, users, trafficSamples } from "../db/schema";
import { eq } from "drizzle-orm";
import { tunnelSocket } from "./tunnel";
import { triggerQuotaSweep } from "./quota-engine";

export const V2RAY_API_PORT = 10085;
export const STATS_INTERVAL_MS = Number(process.env.TOTORO_STATS_INTERVAL_MS ?? 30_000);
const USER_TAG_PREFIX = "u_";

// ---------- gRPC framing (h2c) -----------------------------------------------

/** gRPC data frame wrapping one protobuf message. */
function grpcFrame(proto: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt8(0, 0); // uncompressed
  head.writeUInt32BE(proto.length, 1);
  return Buffer.concat([head, proto]);
}

/** QueryStats{pattern="", reset=bool} — empty pattern matches all counters. */
function queryStatsProto(reset: boolean): Buffer {
  const parts = [Buffer.from([0x0a, 0x00])]; // field1 pattern = ""
  if (reset) parts.push(Buffer.from([0x10, 0x01])); // field2 reset = true
  return Buffer.concat(parts);
}

type GrpcReply = { stats: Array<{ name: string; value: number }>; grpcStatus: string | null };

/**
 * One QueryStats round-trip over an already-connected socket.
 * Resolves with parsed counters; rejects on transport / grpc errors.
 */
function queryStatsOverSocket(sock: net.Socket, reset: boolean, timeoutMs = 10_000): Promise<GrpcReply> {
  return new Promise((resolve, reject) => {
    const session = http2.connect("http://127.0.0.1", {
      createConnection: () => sock,
    } as never);
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { session.close(); } catch { /* ignore */ }
      try { sock.destroy(); } catch { /* ignore */ }
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error("QueryStats 响应超时"))), timeoutMs);

    const req = session.request({
      ":method": "POST",
      ":path": "/v2ray.core.app.stats.command.StatsService/QueryStats",
      "content-type": "application/grpc",
      "te": "trailers",
    });
    req.on("error", (e: Error) => finish(() => reject(new Error(`QueryStats 传输错误：${e.message}`))));
    session.on("error", (e: Error) => finish(() => reject(new Error(`QueryStats 连接错误：${e.message}`))));

    let data = Buffer.alloc(0);
    let trailers: Record<string, string> = {};
    req.on("data", (c: Buffer) => (data = Buffer.concat([data, c])));
    req.on("trailers", (t: Record<string, string>) => (trailers = { ...trailers, ...t }));
    req.on("response", (h) => {
      const st = h["grpc-status"];
      if (typeof st === "string") trailers["grpc-status"] = st;
    });
    req.on("close", () =>
      finish(() => {
        const status = trailers["grpc-status"] ?? null;
        if (status && status !== "0") {
          reject(new Error(`QueryStats grpc-status ${status}: ${trailers["grpc-message"] ?? ""}`));
          return;
        }
        if (data.length < 5) {
          // empty response body = no counters yet (valid, not an error)
          resolve({ stats: [], grpcStatus: status });
          return;
        }
        resolve({ stats: parseStatsResponse(data.subarray(5)), grpcStatus: status });
      }),
    );

    req.end(grpcFrame(queryStatsProto(reset)));
  });
}

/** Minimal protobuf reader for QueryStatsResponse{repeated Stat}. */
function parseStatsResponse(body: Buffer): Array<{ name: string; value: number }> {
  const out: Array<{ name: string; value: number }> = [];
  let i = 0;
  const varint = (buf: Buffer, from: number): [number, number] => {
    let v = 0, sh = 0, p = from;
    for (;;) {
      const x = buf[p++]!;
      v += (x & 0x7f) * 2 ** sh;
      if (!(x & 0x80)) break;
      sh += 7;
    }
    return [v, p];
  };
  while (i < body.length) {
    const tag = body[i++]!;
    if ((tag & 7) !== 2) break; // Stat is the only length-delimited field
    let len: number;
    [len, i] = varint(body, i);
    const stat = body.subarray(i, i + len);
    i += len;
    let name = "", value = 0, j = 0;
    while (j < stat.length) {
      const t = stat[j++]!;
      if ((t >> 3) === 1 && (t & 7) === 2) {
        let l: number;
        [l, j] = varint(stat, j);
        name = stat.subarray(j, j + l).toString("utf8");
        j += l;
      } else if ((t & 7) === 0) {
        [value, j] = varint(stat, j);
      }
    }
    out.push({ name, value });
  }
  return out;
}

// ---------- counters -> deltas -> persistence --------------------------------

type CounterKey = { serverId: string; userTag: string };

type SamplerState = {
  /** Last (read-and-reset) counters per (server, user tag). */
  prev: Map<string, { up: number; down: number }>;
  lastError: string | null;
  lastRunAt: string | null;
  lastOkAt: string | null;
  running: boolean;
};

const samplerStates = new Map<string, SamplerState>();
const samplerTimers = new Map<string, ReturnType<typeof setTimeout>>();

function stateOf(serverId: string): SamplerState {
  let s = samplerStates.get(serverId);
  if (!s) {
    s = { prev: new Map(), lastError: null, lastRunAt: null, lastOkAt: null, running: false };
    samplerStates.set(serverId, s);
  }
  return s;
}

/** u_xxx -> users.id (tags are the first 12 hex chars of the uuid). */
function userIdForTag(tag: string): string | null {
  if (!tag.startsWith(USER_TAG_PREFIX)) return null;
  const hex = tag.slice(USER_TAG_PREFIX.length);
  const row = getDb()
    .select({ id: users.id })
    .from(users)
    .all()
    .find((u) => u.id.replace(/-/g, "").startsWith(hex));
  return row?.id ?? null;
}

function hourStartOf(d = new Date()): { hourStart: string; day: string } {
  const iso = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours())).toISOString();
  return { hourStart: iso, day: iso.slice(0, 10) };
}

/**
 * Append one delta sample into traffic_samples (atomic UPSERT: two
 * concurrent sampler invocations can never lose bytes — the UPDATE adds
 * the delta in SQL, the INSERT covers the first sample of the hour).
 */
function appendSample(serverId: string, userId: string, up: number, down: number): void {
  const db = getDb();
  const { hourStart, day } = hourStartOf();
  const now = new Date().toISOString();
  const res = db
    .update(trafficSamples)
    .set({
      upBytes: up,
      downBytes: down,
      upTotal: up,
      downTotal: down,
      updatedAt: now,
    })
    .where(eq(trafficSamples.id, sampleId(serverId, userId, hourStart)))
    .run();
  // drizzle's sqlite update().run() reports changes via `changes`
  const changed = (res as unknown as { changes: number }).changes ?? 0;
  if (!changed) {
    db.insert(trafficSamples)
      .values({
        id: sampleId(serverId, userId, hourStart),
        serverId,
        userId,
        hourStart,
        day,
        upBytes: up,
        downBytes: down,
        upTotal: up,
        downTotal: down,
      })
      .run();
  }
}

/** Deterministic row id: one row per (server, user, hour). */
function sampleId(serverId: string, userId: string, hourStart: string): string {
  return `${serverId}|${userId}|${hourStart}`;
}

/**
 * Poll one server: QueryStats(reset=true) through the tunnel, translate
 * user counters into deltas and persist. Errors are recorded on the
 * sampler state, never thrown.
 */
export async function sampleServer(serverId: string): Promise<void> {
  const s = stateOf(serverId);
  s.lastRunAt = new Date().toISOString();
  await new Promise<void>((resolve) => {
    const done = (sock: net.Socket | null, err?: Error) => {
      if (err || !sock) {
        s.lastError = err?.message ?? "采样连接失败";
        resolve();
        return;
      }
      void collect(sock, serverId, s, resolve);
    };
    const [server] = getDb()
      .select({ type: servers.type })
      .from(servers)
      .where(eq(servers.id, serverId))
      .all();
    if (server?.type === "local") {
      // panel-managed sing-box on this host: v2ray_api is a plain loopback
      // TCP service — no tunnel needed.
      const sock = net.connect({ host: "127.0.0.1", port: V2RAY_API_PORT, timeout: 8_000 });
      sock.once("connect", () => done(sock));
      sock.once("error", (e: Error) => {
        sock.destroy();
        done(null, new Error(`本地 v2ray_api 连接失败：${e.message}`));
      });
      sock.once("timeout", () => {
        sock.destroy();
        done(null, new Error("本地 v2ray_api 连接超时"));
      });
      return;
    }
    tunnelSocket(serverId, done);
  });
}

/** Read-and-reset counters over an open socket and persist the deltas. */
async function collect(
  sock: net.Socket,
  serverId: string,
  s: SamplerState,
  resolve: () => void,
): Promise<void> {
  try {
    // reset=true: sing-box returns the accumulated values and zeroes
    // them; the values themselves are the delta since the last read.
    const reply = await queryStatsOverSocket(sock, true);
    const now = new Date().toISOString();
    const seen = new Map<string, { up: number; down: number }>();
    let okAny = false;
    for (const { name, value } of reply.stats) {
      const m = /^user>>>(.+)>>>traffic>>>(up|down)link$/.exec(name);
      if (!m) continue;
      const tag = m[1]!;
      const cur = seen.get(tag) ?? { up: 0, down: 0 };
      if (m[2] === "up") cur.up = value;
      else cur.down = value;
      seen.set(tag, cur);
    }
    for (const [tag, cur] of seen) {
      const prev = s.prev.get(tag);
      // counter wrap / restart safety: negative deltas are clamped to 0
      const dUp = prev ? Math.max(0, cur.up - prev.up) : cur.up;
      const dDown = prev ? Math.max(0, cur.down - prev.down) : cur.down;
      s.prev.set(tag, cur);
      if (dUp === 0 && dDown === 0 && prev) continue;
      const userId = userIdForTag(tag) ?? "__unmatched__";
      appendSample(serverId, userId, Math.round(dUp), Math.round(dDown));
      okAny = true;
    }
    s.lastError = null;
    s.lastOkAt = now;
    if (okAny) triggerQuotaSweep();
  } catch (e) {
    s.lastError = (e as Error).message;
  } finally {
    resolve();
  }
}

/** In-memory sampler status (for the API). */
export function samplerStatus(serverId: string): {
  lastRunAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
} {
  const s = samplerStates.get(serverId);
  return {
    lastRunAt: s?.lastRunAt ?? null,
    lastOkAt: s?.lastOkAt ?? null,
    lastError: s?.lastError ?? null,
  };
}

function schedule(serverId: string, ms: number): void {
  const timer = setTimeout(async () => {
    samplerTimers.delete(serverId);
    const s = samplerStates.get(serverId);
    if (!s?.running) return;
    await sampleServer(serverId).catch(() => undefined);
    if (samplerStates.get(serverId)?.running)
      schedule(serverId, ms || STATS_INTERVAL_MS); // 0 = immediate first tick
  }, ms);
  samplerTimers.set(serverId, timer);
}

/** Start the sampler loop for one server (idempotent). */
export function startSampler(serverId: string, intervalMs = STATS_INTERVAL_MS): void {
  const s = stateOf(serverId);
  if (s.running) return;
  s.running = true;
  schedule(serverId, 0); // first sample immediately
}

/** Stop the loop and forget per-server state. */
export function stopSampler(serverId: string): void {
  const s = samplerStates.get(serverId);
  if (s) s.running = false;
  const timer = samplerTimers.get(serverId);
  if (timer) clearTimeout(timer);
  samplerTimers.delete(serverId);
  samplerStates.delete(serverId);
}

/** Test hook: one immediate sample for a server (returns when done). */
export async function sampleOnce(serverId: string): Promise<void> {
  await sampleServer(serverId);
}

// exported for tests
export const __internals = { grpcFrame, queryStatsProto, parseStatsResponse, userIdForTag, hourStartOf, sampleId, appendSample, randomUUID };
