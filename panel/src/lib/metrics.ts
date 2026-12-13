/**
 * Server resource metrics sampler (stage 6, HYPE-87).
 *
 * Reads CPU / memory / disk / network counters straight from /proc over
 * the existing SSH exec layer — no probe agent required:
 *   - CPU: aggregate jiffies from /proc/stat (two samples -> busy %)
 *   - memory: /proc/meminfo MemTotal / MemAvailable
 *   - disk: stat -f on / (root filesystem)
 *   - network: /proc/net/dev summed over external interfaces (rx/tx bytes)
 *
 * Deltas between consecutive samples give rates (bytes/s). Rows are kept
 * for METRICS_RETENTION_HOURS (default 168 = 7 days); the sampler prunes
 * on each run. Idempotent and safe to run per server.
 */
import { randomUUID } from "node:crypto";
import { getDb } from "../db";
import { serverMetrics } from "../db/schema";
import { and, lt } from "drizzle-orm";
import { connectRemote, type RemoteTarget, type Connection } from "./remote";

export const METRICS_INTERVAL_MS = Number(process.env.TOTORO_METRICS_INTERVAL_MS ?? 60_000);
export const METRICS_RETENTION_HOURS = Number(process.env.TOTORO_METRICS_RETENTION_HOURS ?? 168);

type MetricRow = {
  cpuCount: number;
  cpuPercent: number;
  load1: number;
  memTotal: number;
  memUsed: number;
  diskTotal: number;
  diskUsed: number;
  netRxBytes: number;
  netTxBytes: number;
  netRxBps: number;
  netTxBps: number;
};

/** serverId -> last net counters + timestamp (for rate computation). */
const lastNet = new Map<string, { rx: number; tx: number; at: number }>();
/** serverId -> loop timer. */
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** serverId -> last sample (for immediate UI read). */
const lastSample = new Map<string, { at: string; metrics: MetricRow }>();

const PROBE_CMD = `
nproc
cat /proc/stat | grep '^cpu ' | awk '{print $2+$3+$4+$6+$7+$8, $2+$3+$4}'
cat /proc/loadavg | awk '{print $1}'
cat /proc/meminfo | awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{print t, (t-a)*1024}'
df -kP / | awk 'NR==2{print $2*1024, $3*1024}'
awk 'BEGIN{rx=0;tx=0} NR>2 {if ($1 !~ /^(lo:|face|veth|docker|br-)/) {gsub(":","",$1); rx+=$2; tx+=$10}} END{print rx+0, tx+0}' /proc/net/dev
`.trim();

function parseProbe(stdout: string): MetricRow | null {
  const lines = stdout.trim().split("\n").map((l) => l.trim());
  if (lines.length < 6) return null;
  const cpuCount = Number(lines[0]) || 1;
  const load1 = Number(lines[2]) || 0;
  const mem = lines[3]!.split(/\s+/).map(Number);
  const disk = lines[4]!.split(/\s+/).map(Number);
  const net = lines[5]!.split(/\s+/).map(Number);
  if (mem.length < 2 || disk.length < 2 || net.length < 2) return null;
  return {
    cpuCount,
    // filled by the caller from two /proc/stat jiffies samples
    cpuPercent: -1,
    load1,
    memTotal: mem[0] ?? 0,
    memUsed: mem[1] ?? 0,
    diskTotal: disk[0] ?? 0,
    diskUsed: disk[1] ?? 0,
    netRxBytes: net[0] ?? 0,
    netTxBytes: net[1] ?? 0,
    netRxBps: 0,
    netTxBps: 0,
  };
}

async function sampleViaSsh(target: RemoteTarget): Promise<MetricRow | null> {
  let remote: Connection | null = null;
  try {
    remote = await connectRemote(target);
    const r = await remote.exec(PROBE_CMD, 15_000);
    if (r.code !== 0) return null;
    const parsed = parseProbe(r.stdout);
    if (!parsed) return null;

    // CPU %: /proc/stat gives cumulative jiffies; the exec layer has no
    // state, so sample twice in-process with a short gap.
    const cpuLine1 = r.stdout.split("\n")[1]?.trim().split(/\s+/).map(Number) ?? [];
    await new Promise((res) => setTimeout(res, 400));
    const r2 = await remote.exec(
      "cat /proc/stat | grep '^cpu ' | awk '{print $2+$3+$4+$6+$7+$8, $2+$3+$4}'",
      10_000,
    );
    const cpuLine2 = r2.stdout.trim().split(/\s+/).map(Number);
    if (cpuLine1.length >= 2 && cpuLine2.length >= 2) {
      const totalDelta = (cpuLine2[0] ?? 0) - (cpuLine1[0] ?? 0);
      const busyDelta = (cpuLine2[1] ?? 0) - (cpuLine1[1] ?? 0);
      if (totalDelta > 0) parsed.cpuPercent = Math.min(100, Math.max(0, (busyDelta / totalDelta) * 100));
    }

    // net rates from the previous sample of this server
    const key = metricsKey(target);
    const prevNet = lastNet.get(key);
    const now = Date.now();
    if (prevNet) {
      const dt = (now - prevNet.at) / 1000;
      if (dt > 0) {
        parsed.netRxBps = Math.max(0, (parsed.netRxBytes - prevNet.rx) / dt);
        parsed.netTxBps = Math.max(0, (parsed.netTxBytes - prevNet.tx) / dt);
      }
    }
    lastNet.set(key, { rx: parsed.netRxBytes, tx: parsed.netTxBytes, at: now });
    return parsed as MetricRow;
  } catch {
    return null;
  } finally {
    remote?.close();
  }
}

function metricsKey(t: RemoteTarget): string {
  return `${t.host}:${t.port}:${t.username}`;
}

export async function sampleServerMetrics(serverId: string, target: RemoteTarget): Promise<MetricRow | null> {
  const m = await sampleViaSsh(target);
  if (!m) return null;
  const now = new Date().toISOString();
  getDb()
    .insert(serverMetrics)
    .values({
      id: randomUUID(),
      serverId,
      sampledAt: now,
      ...m,
    })
    .run();
  lastSample.set(serverId, { at: now, metrics: m });
  pruneMetrics(serverId);
  return m;
}

/** Delete samples older than the retention window (best effort). */
function pruneMetrics(serverId: string): void {
  try {
    const cutoff = new Date(Date.now() - METRICS_RETENTION_HOURS * 3600_000).toISOString();
    getDb()
      .delete(serverMetrics)
      .where(and(lt(serverMetrics.sampledAt, cutoff)))
      .run();
  } catch {
    /* pruning must never break sampling */
  }
}

export function metricsStatus(serverId: string): { at: string | null; metrics: MetricRow | null } {
  const s = lastSample.get(serverId);
  return { at: s?.at ?? null, metrics: s?.metrics ?? null };
}

function schedule(serverId: string, target: RemoteTarget, ms: number): void {
  const timer = setTimeout(async () => {
    timers.delete(serverId);
    if (!timers.has(serverId) && !activeLoops.has(serverId)) return;
    await sampleServerMetrics(serverId, target).catch(() => undefined);
    if (activeLoops.has(serverId)) schedule(serverId, target, ms);
  }, ms);
  timers.set(serverId, timer);
}

const activeLoops = new Set<string>();

/** Start the metrics loop for one server (idempotent). */
export function startMetricsLoop(serverId: string, target: RemoteTarget, intervalMs = METRICS_INTERVAL_MS): void {
  if (activeLoops.has(serverId)) return;
  activeLoops.add(serverId);
  schedule(serverId, target, 0);
}

/** Stop the loop for one server. */
export function stopMetricsLoop(serverId: string): void {
  activeLoops.delete(serverId);
  const timer = timers.get(serverId);
  if (timer) clearTimeout(timer);
  timers.delete(serverId);
  lastSample.delete(serverId);
}

export const __internals = { parseProbe, PROBE_CMD };
