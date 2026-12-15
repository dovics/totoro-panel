/**
 * Monitor sweep (HYPE-86 + HYPE-104/105): keeps per-server live monitoring
 * (connections poller + traffic sampler) aligned with server reachability:
 *   - the panel-local instance: while the supervised sing-box process runs
 *   - type='ssh' servers:       while their SSH tunnel is connected
 *
 * A short periodic sweep makes monitoring self-heal after tunnel outages or
 * local restarts without each viewer having to request them.
 */
import { sshServers, LOCAL_SERVER_ID } from "./local-instance";
import { tunnelState } from "./tunnel";
import { statusLocal } from "../singbox/supervisor";
import { startCollector, stopCollector, collectorState } from "./logcollector";
import { startPoller, stopPoller, pollStatus } from "./live";
import { startSampler, stopSampler } from "./stats";
import { fetchConnections } from "./clash-client";
import { setIngestHook } from "./live";
import { fanoutSnapshot } from "./ws-hub";

const SWEEP_INTERVAL_MS = Number(process.env.TOTORO_LOG_SWEEP_MS ?? 10_000);

let timer: ReturnType<typeof setInterval> | null = null;

/**
 * Monitor sweep: one pass aligning collectors + live pollers/samplers with
 * the set of servers that currently have a reachable Clash API path.
 */
export function sweepCollectors(): void {
  const wanted = new Set<string>();
  // HYPE-106: the local instance is a fixed id, not a servers row — only
  // while the supervisor actually runs the process (the Clash API loopback
  // port only exists then).
  if (statusLocal(LOCAL_SERVER_ID).running) wanted.add(LOCAL_SERVER_ID);
  for (const s of sshServers()) {
    if (s.host && tunnelState(s.id)?.status === "connected") {
      wanted.add(s.id);
    }
  }
  for (const id of wanted) {
    // collectors live while wanted; startCollector is idempotent
    if (!collectorState(id)) startCollector(id);
    // HYPE-105: live connections poller + traffic sampler ride the same
    // reachability signal (both idempotent). The ingest hook fans each
    // fresh snapshot out to open WS browsers, same as the SSH path.
    startPoller(id, 1_000, fetchConnections);
    setIngestHook(id, (sid) => fanoutSnapshot(sid));
    startSampler(id);
  }
  for (const id of [LOCAL_SERVER_ID, ...sshServers().map((r) => r.id)]) {
    if (!wanted.has(id)) {
      stopCollector(id);
      // HYPE-105: stop the poll loop when the process/tunnel goes away —
      // startPoller guards against double-start so the sweep can resume it.
      stopPoller(id);
      stopSampler(id);
    }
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
