/**
 * Config drift detection (HYPE-99 fix #2).
 *
 * Compares, per server, the moment a credential was last changed in the
 * panel (user_inbound.updated_at) against the moment the server's config
 * was last applied successfully (config_state.applied_at). A credential
 * change newer than the last successful apply means the server may still
 * be running the old credential — either the automatic resync failed
 * (SSH unreachable etc.) or an older panel version rotated without
 * redeploying. Surfaced so the UI can flag the server until a successful
 * apply clears it.
 *
 * Detection is timestamp-based on purpose: reading every remote host's
 * live config on each dashboard poll would need one SSH session per
 * server. A successful apply (local or remote) always stamps
 * config_state, so "applied_at >= last credential change" is a reliable
 * "in sync" signal.
 */
import { getDb } from "../db";
import { servers, inbounds, userInbound, configState } from "../db/schema";
import { eq } from "drizzle-orm";
import { LOCAL_SERVER_ID } from "./local-instance";

export type ServerDrift = {
  serverId: string;
  serverName: string;
  serverType: string;
  /** True when a credential changed after the last successful apply. */
  drifted: boolean;
  /** ISO time of the newest credential change newer than the last apply. */
  lastCredentialChange?: string;
  /** ISO time of the last successful apply covering it (null = never applied). */
  lastAppliedAt?: string | null;
  /** Affected inbound tags (the nodes whose credentials moved). */
  affectedTags: string[];
};

export function detectDrift(): ServerDrift[] {
  const db = getDb();
  const serverRows = db.select().from(servers).all();
  const inboundRows = db.select().from(inbounds).all();
  const inboundById = new Map(inboundRows.map((i) => [i.id, i]));
  const links = db.select().from(userInbound).all();

  // newest credential change per server (via its inbounds)
  const newestChangeByServer = new Map<string, { at: string; tags: Set<string> }>();
  for (const l of links) {
    const inb = inboundById.get(l.inboundId);
    if (!inb) continue;
    const at = l.updatedAt || l.createdAt;
    if (!at) continue;
    const cur = newestChangeByServer.get(inb.serverId);
    if (!cur || at > cur.at) {
      newestChangeByServer.set(inb.serverId, { at, tags: new Set(cur ? [...cur.tags, inb.tag] : [inb.tag]) });
    } else if (at === cur.at) {
      cur.tags.add(inb.tag);
    }
  }

  const out: ServerDrift[] = [];
  for (const srv of serverRows) {
    if (srv.type === "local") continue; // legacy pre-HYPE-106 row
    const change = newestChangeByServer.get(srv.id);
    if (!change) {
      out.push({ serverId: srv.id, serverName: srv.name, serverType: srv.type, drifted: false, affectedTags: [] });
      continue;
    }
    const [state] = db.select().from(configState).where(eq(configState.serverId, srv.id)).all();
    const appliedAt = state?.status === "ok" ? state.appliedAt : null;
    const drifted = !appliedAt || appliedAt < change.at;
    out.push({
      serverId: srv.id,
      serverName: srv.name,
      serverType: srv.type,
      drifted,
      ...(drifted ? { lastCredentialChange: change.at } : {}),
      lastAppliedAt: appliedAt,
      affectedTags: [...change.tags],
    });
  }
  // HYPE-106: the panel-local instance has no servers row, but its
  // inbounds (server_id='local') participate in drift exactly like any
  // remote's — append a virtual entry keyed by the fixed instance id.
  {
    const change = newestChangeByServer.get(LOCAL_SERVER_ID);
    if (change) {
      const [state] = db.select().from(configState).where(eq(configState.serverId, LOCAL_SERVER_ID)).all();
      const appliedAt = state?.status === "ok" ? state.appliedAt : null;
      const drifted = !appliedAt || appliedAt < change.at;
      out.push({
        serverId: LOCAL_SERVER_ID,
        serverName: "本地 sing-box",
        serverType: "local",
        drifted,
        ...(drifted ? { lastCredentialChange: change.at } : {}),
        lastAppliedAt: appliedAt,
        affectedTags: [...change.tags],
      });
    }
  }
  return out;
}

/** Drifted servers only — the shape the dashboard badge consumes. */
export function driftedServers(): ServerDrift[] {
  return detectDrift().filter((d) => d.drifted);
}
