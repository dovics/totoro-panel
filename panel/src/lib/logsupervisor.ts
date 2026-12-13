/**
 * Log collector sweep (stage 7, HYPE-88).
 *
 * Keeps one log collector running per server that has a reachable Clash
 * API path:
 *   - type='local' servers: always (loopback Clash API on this host)
 *   - type='ssh' servers:   while their SSH tunnel is connected
 *
 * A short periodic sweep makes collectors self-heal after tunnel
 * outages without each viewer having to request them. Stopped collectors
 * of deleted servers are torn down here as well.
 */
import { getDb } from "../db";
import { servers } from "../db/schema";
import { tunnelState } from "./tunnel";
import { startCollector, stopCollector, collectorState } from "./logcollector";

const SWEEP_INTERVAL_MS = Number(process.env.TOTORO_LOG_SWEEP_MS ?? 10_000);

let timer: ReturnType<typeof setInterval> | null = null;

/** One sweep: align running collectors with the set of eligible servers. */
export function sweepCollectors(): void {
  const rows = getDb().select().from(servers).all();
  const wanted = new Set<string>();
  for (const s of rows) {
    if (s.type === "local") {
      wanted.add(s.id);
    } else if (s.type === "ssh" && s.host && tunnelState(s.id)?.status === "connected") {
      wanted.add(s.id);
    }
  }
  for (const id of wanted) {
    // collectors live while wanted; startCollector is idempotent
    if (!collectorState(id)) startCollector(id);
  }
  for (const id of [...new Set(rows.map((r) => r.id))]) {
    if (!wanted.has(id)) stopCollector(id);
  }
}

/** Start the periodic sweep (idempotent, called from bootstrap). */
export function startLogCollectorSweep(intervalMs = SWEEP_INTERVAL_MS): void {
  if (timer) return;
  timer = setInterval(() => {
    try {
      sweepCollectors();
    } catch (e) {
      console.error("[log-sweep] failed:", (e as Error).message);
    }
  }, intervalMs);
  timer.unref?.();
}

export function stopLogCollectorSweep(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
