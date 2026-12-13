/**
 * WS fan-out hub for live connection snapshots (stage 5, HYPE-86).
 *
 * Panel-side fan-out: a per-server poller (~1s) pulls Clash API
 * /connections over the SSH tunnel; every panel client watching the
 * server receives the derived snapshot as one JSON frame per tick.
 * (Raw Clash WS passthrough was rejected: Clash's firehose is
 * per-connection, so N viewers would mean N tunnels streams and no
 * shared rate derivation.)
 */
import { liveSnapshot, pollStatus } from "./live";
import { tunnelState } from "./tunnel";

export type WsLike = { send(data: string): void; close(): void };

const clientsByServer = new Map<string, Set<WsLike>>();

export function addClient(serverId: string, client: WsLike): void {
  let set = clientsByServer.get(serverId);
  if (!set) {
    set = new Set();
    clientsByServer.set(serverId, set);
  }
  set.add(client);
}

export function removeClient(serverId: string, client: WsLike): void {
  const set = clientsByServer.get(serverId);
  if (!set) return;
  set.delete(client);
  if (set.size === 0) clientsByServer.delete(serverId);
}

export function clientCount(serverId: string): number {
  return clientsByServer.get(serverId)?.size ?? 0;
}

/** Push the latest snapshot to every client of this server. */
export function fanoutSnapshot(serverId: string): void {
  const set = clientsByServer.get(serverId);
  if (!set || set.size === 0) return;
  const frame = JSON.stringify({
    type: "connections",
    serverId,
    tunnel: tunnelState(serverId),
    poll: pollStatus(serverId),
    snapshot: liveSnapshot(serverId),
  });
  for (const client of [...set]) {
    try {
      client.send(frame);
    } catch {
      try { client.close(); } catch { /* ignore */ }
      removeClient(serverId, client);
    }
  }
}
