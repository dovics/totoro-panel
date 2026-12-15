/**
 * Live connection & device monitoring (stage 5, HYPE-86).
 *
 * Realtime path: a per-server poller (~1s) pulls Clash API /connections
 * through the SSH tunnel; the browser consumes it as
 *   - GET /servers/:id/live-connections   JSON snapshot (robust default)
 *   - WS   /servers/:id/ws/connections    pushed snapshots (~1s cadence)
 *
 * Devices: rows in the devices table auto-register on first sight per
 * (server, source IP); alias/notes are operator-editable. Online = active
 * connection seen within the last 3 minutes.
 *
 * Tunnels: lib/tunnel.ts — SSH -L style forwarding to each server's
 * loopback Clash API with auto-reconnect; no secrets stored.
 */
import { Hono } from "hono";
import { getDb } from "../db";
import { devices, servers } from "../db/schema";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { actorFrom, recordAudit } from "../lib/audit";
import { ipOf } from "./route-helpers";
import {
  ensureTunnel,
  stopTunnel,
  tunnelState,
  allTunnelStates,
  REMOTE_CLASH_PORT,
} from "../lib/tunnel";
import { startSampler, stopSampler } from "../lib/stats";
import type { ServerAuthMode } from "../lib/server-secrets";
import {
  ingestConnections,
  liveSnapshot,
  pollStatus,
  startPoller,
  stopPoller,
  setIngestHook,
  type ClashConnectionsReply,
} from "../lib/live";
import { clashGet, fetchConnections, closeConnection } from "../lib/clash-client";
import { addClient, removeClient, clientCount, fanoutSnapshot } from "../lib/ws-hub";
import { statusLocal } from "../singbox/supervisor";
import { LOCAL_SERVER_ID } from "../singbox/egress";

/**
 * Register the WS fan-out hook for one server (called from ensureMonitoring).
 */
function hookFanout(serverId: string): void {
  setIngestHook(serverId, (sid) => fanoutSnapshot(sid));
}

const POLL_INTERVAL_MS = 1_000;

/** A local-instance snapshot older than this counts as stale (no live data). */
const LOCAL_FRESH_MS = 30_000;

/**
 * One inline /connections fetch+ingest for the local sing-box instance
 * (HYPE-104). Local servers have no SSH tunnel — their Clash API is plain
 * loopback (see tunnelSocket's direct branch) — so instead of a background
 * poller the dashboard refreshes the snapshot right inside its own
 * /api/dashboard-live request (~3s cadence). Fails silently when the
 * instance is down; the snapshot then just goes stale.
 */
async function refreshLocalSnapshot(): Promise<void> {
  try {
    const reply = await clashGet<ClashConnectionsReply>(LOCAL_SERVER_ID, "/connections", 2_500);
    ingestConnections(LOCAL_SERVER_ID, reply);
  } catch {
    /* instance unreachable — dashboard falls back to the idle/empty state */
  }
}

type SshServer = {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string | null;
  authMode: string;
  secretEnc: string | null;
};

function loadSshServer(id: string): { server: SshServer } | { error: string; status: number } {
  const db = getDb();
  const [row] = db.select().from(servers).where(eq(servers.id, id)).all();
  if (!row) return { error: "服务器不存在", status: 404 };
  if (row.type !== "ssh") return { error: "仅 SSH 类型服务器支持实时监控", status: 400 };
  if (!row.host) return { error: "服务器未配置 SSH 主机", status: 400 };
  return {
    server: {
      id: row.id,
      name: row.name,
      host: row.host,
      port: row.port ?? 22,
      username: row.username,
      authMode: row.authMode,
      secretEnc: row.secretEnc,
    },
  };
}

/** Ensure the tunnel + poller for one server are running (idempotent). */
async function ensureMonitoring(serverId: string) {
  const db = getDb();
  const [row] = db.select().from(servers).where(eq(servers.id, serverId)).all();
  if (!row || row.type !== "ssh" || !row.host) return null;
  const state = await ensureTunnel(
    {
      serverId: row.id,
      host: row.host,
      port: row.port ?? 22,
      username: row.username ?? "root",
      authMode: row.authMode as ServerAuthMode,
      secretEnc: row.secretEnc,
    },
    12_000,
  );
  if (state.status === "connected") {
    startPoller(serverId, POLL_INTERVAL_MS, fetchConnections);
    hookFanout(serverId);
    // traffic sampler rides the same tunnel (stage 6)
    startSampler(serverId);
  }
  return state;
}

export function connectionRoutes() {
  const routes = new Hono();

  // Info route for the WebSocket stream (the actual WS upgrade is handled
  // in server.ts via Bun's upgrade handler at /api/ws/connections/:id).
  routes.get("/servers/:id/ws/connections", (c) => {
    const id = c.req.param("id");
    return c.json({
      serverId: id,
      wsPath: `/api/ws/connections/${id}`,
      clients: clientCount(id),
      hint: "连接该 WebSocket 路径接收实时连接快照（~1s 一帧）",
    });
  });

  // ---- tunnels ----------------------------------------------------------------

  // POST /servers/:id/tunnel/ensure — open (or report) the SSH tunnel
  routes.post("/servers/:id/tunnel/ensure", async (c) => {
    const loaded = loadSshServer(c.req.param("id"));
    if ("error" in loaded) return c.json({ error: loaded.error }, loaded.status as 404 | 400);
    const state = await ensureMonitoring(loaded.server.id);
    if (state?.status === "connected") {
      recordAudit({
        actor: actorFrom(c),
        action: "server.tunnel",
        target: `server:${loaded.server.id}`,
        detail: `SSH 监控隧道已连接（面板 127.0.0.1:${state.localPort} → 服务器 127.0.0.1:${REMOTE_CLASH_PORT}）`,
        ip: ipOf(c),
      });
    }
    return c.json({ ok: state?.status === "connected", state });
  });

  // POST /servers/:id/tunnel/stop — close tunnel & poller
  routes.post("/servers/:id/tunnel/stop", async (c) => {
    const id = c.req.param("id");
    await stopTunnel(id);
    stopPoller(id);
    stopSampler(id);
    // stage 7: the log collector rides the same tunnel
    const { stopCollector } = await import("../lib/logcollector");
    stopCollector(id);
    recordAudit({
      actor: actorFrom(c),
      action: "server.tunnel-stop",
      target: `server:${id}`,
      detail: "SSH 监控隧道已关闭",
      ip: ipOf(c),
    });
    return c.json({ ok: true });
  });

  // GET /tunnels — every known tunnel state (servers page badges)
  routes.get("/tunnels", (c) => c.json({ tunnels: allTunnelStates() }));

  // ---- live connections ---------------------------------------------------------

  // GET /servers/:id/live-connections — latest snapshot + tunnel/poll status
  routes.get("/servers/:id/live-connections", (c) => {
    const id = c.req.param("id");
    return c.json({
      serverId: id,
      tunnel: tunnelState(id),
      poll: pollStatus(id),
      snapshot: liveSnapshot(id),
    });
  });

  // ---- devices --------------------------------------------------------------------

  // GET /devices?serverId=…&q=… — registry joined with live state
  routes.get("/devices", (c) => {
    const db = getDb();
    const serverId = c.req.query("serverId");
    const q = c.req.query("q");
    const rows = serverId
      ? db.select().from(devices).where(eq(devices.serverId, serverId)).all()
      : db.select().from(devices).all();
    const withLive = rows.map((r) => {
      const snap = liveSnapshot(r.serverId);
      const live = snap?.devices.find((d) => d.ip === r.ip) ?? null;
      return {
        id: r.id,
        serverId: r.serverId,
        ip: r.ip,
        alias: r.alias,
        notes: r.notes,
        firstSeenAt: r.firstSeenAt,
        // live last-seen wins: the registry row can lag the current poll
        lastSeenAt: live?.lastSeen ?? r.lastSeenAt,
        online: live?.online ?? false,
        activeConns: live?.activeConns ?? 0,
        upBps: live?.upBps ?? 0,
        downBps: live?.downBps ?? 0,
      };
    });
    const filtered = q
      ? withLive.filter(
          (d) =>
            d.ip.includes(q) ||
            (d.alias ?? "").toLowerCase().includes(q.toLowerCase()) ||
            (d.notes ?? "").toLowerCase().includes(q.toLowerCase()),
        )
      : withLive;
    filtered.sort((a, b) => (a.lastSeenAt < b.lastSeenAt ? 1 : -1));
    return c.json({ devices: filtered });
  });

  // PATCH /devices/:id — operator-editable alias / notes
  routes.patch("/devices/:id", async (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({ alias: z.string().max(64).nullable(), notes: z.string().max(500).nullable() })
      .partial()
      .safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "参数错误：alias / notes 需为字符串或 null" }, 400);
    }
    const [row] = db.select().from(devices).where(eq(devices.id, id)).all();
    if (!row) return c.json({ error: "设备不存在" }, 404);
    const updates: Partial<{ alias: string | null; notes: string | null; updatedAt: string }> = {
      updatedAt: new Date().toISOString(),
    };
    if (parsed.data.alias !== undefined) updates.alias = parsed.data.alias;
    if (parsed.data.notes !== undefined) updates.notes = parsed.data.notes;
    db.update(devices).set(updates).where(eq(devices.id, id)).run();
    recordAudit({
      actor: actorFrom(c),
      action: "device.update",
      target: `device:${id}`,
      detail: `更新设备信息（IP ${row.ip}）${parsed.data.alias !== undefined ? `：别名「${parsed.data.alias ?? "(清除)"}」` : ""}`,
      ip: ipOf(c),
    });
    const [updated] = db.select().from(devices).where(eq(devices.id, id)).all();
    return c.json({ ok: true, device: updated });
  });

  // DELETE /devices/:id — forget a device (re-registers on next sight)
  routes.delete("/devices/:id", async (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const [row] = db.select().from(devices).where(eq(devices.id, id)).all();
    if (!row) return c.json({ error: "设备不存在" }, 404);
    db.delete(devices).where(eq(devices.id, id)).run();
    recordAudit({
      actor: actorFrom(c),
      action: "device.delete",
      target: `device:${id}`,
      detail: `移除设备台账记录（IP ${row.ip}；再次连入时自动重新登记）`,
      ip: ipOf(c),
    });
    return c.json({ ok: true });
  });

  // ---- connection control (Clash API DELETE, audited) -----------------------------

  // DELETE /servers/:id/clash/connections/:connId — kill one connection
  routes.delete("/servers/:id/clash/connections/:connId", async (c) => {
    const loaded = loadSshServer(c.req.param("id"));
    if ("error" in loaded) return c.json({ error: loaded.error }, loaded.status as 404 | 400);
    const connId = c.req.param("connId");
    const st = tunnelState(loaded.server.id);
    if (!st || st.status !== "connected" || !st.localPort) {
      return c.json({ ok: false, error: "监控隧道未连接，无法下发断开命令" }, 503);
    }
    try {
      await closeConnection(loaded.server.id, connId);
      recordAudit({
        actor: actorFrom(c),
        action: "device.disconnect",
        target: `server:${loaded.server.id}`,
        detail: `断开连接 ${connId}`,
        ip: ipOf(c),
      });
      return c.json({ ok: true });
    } catch (e) {
      recordAudit({
        actor: actorFrom(c),
        action: "device.disconnect",
        target: `server:${loaded.server.id}`,
        detail: `断开连接失败：${(e as Error).message}`,
        ip: ipOf(c),
      });
      return c.json({ ok: false, error: (e as Error).message }, 502);
    }
  });

  // ---- dashboard aggregates ----------------------------------------------------------

  // GET /dashboard-live — per-server rates / devices / connections for the homepage
  routes.get("/dashboard-live", async (c) => {
    const db = getDb();
    const rows = db.select().from(servers).all();
    const out: Array<{
      serverId: string;
      name: string;
      type: string;
      tunnelStatus: string | null;
      monitoring: boolean;
      /** HYPE-104: local-instance supervisor state (null for SSH servers). */
      localRunning: boolean | null;
      localPid: number | null;
      localStartedAt: string | null;
      localLastError: string | null;
      upBps: number;
      downBps: number;
      activeConns: number;
      onlineDevices: number;
    }> = [];
    for (const s of rows) {
      if (s.type === "local") {
        // No SSH tunnel for the local instance: pull live data inline while
        // the supervisor reports the process running (HYPE-104). Without
        // this the local row always showed monitoring=false and zero rates.
        const sup = statusLocal(LOCAL_SERVER_ID);
        if (sup.running) await refreshLocalSnapshot();
      }
      const snap = liveSnapshot(s.id);
      const st = tunnelState(s.id);
      // HYPE-104: the local instance has no SSH tunnel — its health comes
      // from the local supervisor instead, so the dashboard can show run
      // state without polling a second endpoint.
      const local = s.type === "local" ? statusLocal(s.id) : null;
      const fresh =
        !!snap && Date.now() - new Date(snap.fetchedAt).getTime() < LOCAL_FRESH_MS;
      // SSH: the tunnel being up means live data flows. Local: only a fresh
      // snapshot counts — stale data (instance stopped) reports as zeroes.
      const monitoring = s.type === "local" ? fresh : st?.status === "connected";
      const live = s.type === "local" && !fresh ? null : snap;
      out.push({
        serverId: s.id,
        name: s.name,
        type: s.type,
        tunnelStatus: st?.status ?? null,
        monitoring,
        localRunning: local ? local.running : null,
        localPid: local?.pid ?? null,
        localStartedAt: local?.startedAt ?? null,
        localLastError: local?.lastError ?? null,
        upBps: live?.upBps ?? 0,
        downBps: live?.downBps ?? 0,
        activeConns: live?.connections.length ?? 0,
        onlineDevices: live?.devices.filter((d) => d.online).length ?? 0,
      });
    }
    return c.json({ servers: out, fetchedAt: new Date().toISOString() });
  });

  return routes;
}
