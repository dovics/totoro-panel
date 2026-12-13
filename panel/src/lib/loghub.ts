/**
 * In-process log fan-out hub (stage 7, HYPE-88).
 *
 * Panel-side fan-out for realtime log lines: the per-server collector
 * (lib/logcollector.ts) persists each entry and calls fanoutLog() —
 * every WS client subscribed to this server receives the entry
 * immediately, giving a <1s path from sing-box log line to browser.
 *
 * A small per-server ring buffer keeps the last N lines so a freshly
 * opened tail socket paints immediately without waiting for traffic.
 */
import type { LogEntry } from "./logstore";

export type PanelLogEntry = LogEntry;

export type WsLike = { send(data: string): void; close(): void };

const RING_SIZE = 500;

const clientsByServer = new Map<string, Set<WsLike>>();
const ringByServer = new Map<string, PanelLogEntry[]>();

export function addLogClient(serverId: string, client: WsLike): void {
  let set = clientsByServer.get(serverId);
  if (!set) {
    set = new Set();
    clientsByServer.set(serverId, set);
  }
  set.add(client);
}

export function removeLogClient(serverId: string, client: WsLike): void {
  const set = clientsByServer.get(serverId);
  if (!set) return;
  set.delete(client);
  if (set.size === 0) clientsByServer.delete(serverId);
}

export function logClientCount(serverId: string): number {
  return clientsByServer.get(serverId)?.size ?? 0;
}

/** Replay the ring buffer to one client (initial paint of the tail). */
export function replayLog(serverId: string, client: WsLike, limit = RING_SIZE): void {
  const ring = ringByServer.get(serverId) ?? [];
  for (const entry of ring.slice(-limit)) {
    try {
      client.send(JSON.stringify({ type: "log", serverId, entry }));
    } catch {
      return;
    }
  }
}

/** Push one entry to every subscriber; also remember it in the ring. */
export function fanoutLog(serverId: string, entry: PanelLogEntry): void {
  const ring = ringByServer.get(serverId) ?? [];
  ring.push(entry);
  if (ring.length > RING_SIZE) ring.splice(0, ring.length - RING_SIZE);
  ringByServer.set(serverId, ring);

  const set = clientsByServer.get(serverId);
  if (!set || set.size === 0) return;
  const frame = JSON.stringify({ type: "log", serverId, entry });
  for (const client of [...set]) {
    try {
      client.send(frame);
    } catch {
      try { client.close(); } catch { /* ignore */ }
      removeLogClient(serverId, client);
    }
  }
}

/** Drop all state for a server (collector stopped / server deleted). */
export function clearLogHub(serverId: string): void {
  clientsByServer.delete(serverId);
  ringByServer.delete(serverId);
}

/** Test hook: wipe all hub state. */
export function resetLogHub(): void {
  clientsByServer.clear();
  ringByServer.clear();
}
