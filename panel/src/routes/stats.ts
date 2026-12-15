/**
 * Traffic statistics, quota management and server metrics (stage 6, HYPE-87).
 *
 *  GET  /api/traffic/summary?days=7         per-user totals (dashboard cards)
 *  GET  /api/traffic/daily?userId&days      one user's per-day series
 *  GET  /api/traffic/hourly?userId&hours    one user's per-hour series
 *  GET  /api/traffic/overview               per-user rows joined with quota state
 *  GET  /api/users/:id/traffic              user detail: daily series + usage + devices
 *  POST /api/users/:id/unblock              lift a quota/expiry block + re-apply config
 *  GET  /api/users/:id/quota-history        quota_events trail
 *  GET  /api/servers/:id/metrics            recent resource samples (SSH /proc)
 *  GET  /api/servers/:id/stats-status       sampler status for one server
 *
 * All reads are plain SQL over traffic_samples / server_metrics; the
 * sampler (lib/stats.ts) and metrics sampler (lib/metrics.ts) own the
 * writes.
 */
import { Hono } from "hono";
import { getDb } from "../db";
import { servers, trafficSamples, serverMetrics, users, devices, userInbound, inbounds } from "../db/schema";
import { and, eq, gte, desc } from "drizzle-orm";
import { actorFrom, recordAudit } from "../lib/audit";
import { ipOf } from "./route-helpers";
import { samplerStatus } from "../lib/stats";
import { metricsStatus } from "../lib/metrics";
import { quotaUsage, unblockUser, enforceQuotas, quotaHistory, fmtBytes } from "../lib/quota";

function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

function dayString(offsetDays = 0): string {
  return new Date(Date.now() - offsetDays * 86_400_000).toISOString().slice(0, 10);
}

export function statsRoutes() {
  const routes = new Hono();

  // ---- per-user aggregates -----------------------------------------------------

  // GET /traffic/overview — every user + quota state + used bytes (period + 30d)
  // HYPE-110: optional ?serverId= scopes the traffic numbers to one instance;
  // quota fields stay global (quota enforcement counts every server).
  routes.get("/traffic/overview", (c) => {
    const db = getDb();
    const serverId = c.req.query("serverId") || null;
    const rows = db.select().from(users).all();
    const out = rows.map((u) => {
      const usage = quotaUsage(u);
      // last 30d total regardless of quota period
      const since = daysAgoIso(30);
      const recentConds = [eq(trafficSamples.userId, u.id), gte(trafficSamples.hourStart, since)];
      if (serverId) recentConds.push(eq(trafficSamples.serverId, serverId));
      const recent = db
        .select({ up: trafficSamples.upBytes, down: trafficSamples.downBytes })
        .from(trafficSamples)
        .where(and(...recentConds))
        .all();
      const recentBytes = recent.reduce((acc, r) => acc + r.up + r.down, 0);
      // per-instance period up/down when filtered (global otherwise)
      let upBytes = usage.upBytes;
      let downBytes = usage.downBytes;
      if (serverId) {
        const periodConds = [eq(trafficSamples.userId, u.id), gte(trafficSamples.hourStart, usage.periodStart), eq(trafficSamples.serverId, serverId)];
        const prow = db
          .select({ up: trafficSamples.upBytes, down: trafficSamples.downBytes })
          .from(trafficSamples)
          .where(and(...periodConds))
          .all();
        upBytes = prow.reduce((acc, r) => acc + r.up, 0);
        downBytes = prow.reduce((acc, r) => acc + r.down, 0);
      }
      return {
        id: u.id,
        username: u.username,
        enabled: u.enabled,
        expired: !!u.expiresAt && u.expiresAt <= new Date().toISOString(),
        quotaBytes: u.quotaBytes,
        quotaReset: u.quotaReset,
        usedBytes: usage.usedBytes,
        upBytes,
        downBytes,
        recentBytes,
        exceeded: usage.exceeded,
        periodStart: usage.periodStart,
        periodEnd: usage.periodEnd,
      };
    });
    const filtered = serverId ? out.filter((r) => r.recentBytes > 0 || r.upBytes > 0 || r.downBytes > 0) : out;
    filtered.sort((a, b) => b.recentBytes - a.recentBytes);
    return c.json({ users: filtered, fetchedAt: new Date().toISOString() });
  });

  // GET /traffic/summary?days=N — totals per day across all users (dashboard chart)
  // HYPE-110: optional ?serverId= scopes the series to one instance.
  routes.get("/traffic/summary", (c) => {
    const days = Math.min(Math.max(Number(c.req.query("days") ?? 7), 1), 90);
    const serverId = c.req.query("serverId") || null;
    const since = daysAgoIso(days);
    const conds = [gte(trafficSamples.hourStart, since)];
    if (serverId) conds.push(eq(trafficSamples.serverId, serverId));
    const rows = getDb()
      .select({
        day: trafficSamples.day,
        up: trafficSamples.upBytes,
        down: trafficSamples.downBytes,
      })
      .from(trafficSamples)
      .where(and(...conds))
      .all();
    const byDay = new Map<string, { up: number; down: number }>();
    for (const r of rows) {
      const cur = byDay.get(r.day) ?? { up: 0, down: 0 };
      cur.up += r.up;
      cur.down += r.down;
      byDay.set(r.day, cur);
    }
    const series = [...byDay.entries()]
      .map(([day, v]) => ({ day, upBytes: v.up, downBytes: v.down }))
      .sort((a, b) => (a.day < b.day ? -1 : 1));
    return c.json({ days, series });
  });

  // GET /traffic/daily?userId=&days= — one user's per-day series
  routes.get("/traffic/daily", (c) => {
    const userId = c.req.query("userId");
    if (!userId) return c.json({ error: "缺少 userId" }, 400);
    const days = Math.min(Math.max(Number(c.req.query("days") ?? 7), 1), 90);
    const since = daysAgoIso(days);
    const rows = getDb()
      .select({
        day: trafficSamples.day,
        up: trafficSamples.upBytes,
        down: trafficSamples.downBytes,
      })
      .from(trafficSamples)
      .where(and(eq(trafficSamples.userId, userId), gte(trafficSamples.hourStart, since)))
      .all();
    const byDay = new Map<string, { up: number; down: number }>();
    for (const r of rows) {
      const cur = byDay.get(r.day) ?? { up: 0, down: 0 };
      cur.up += r.up;
      cur.down += r.down;
      byDay.set(r.day, cur);
    }
    const series = [...byDay.entries()]
      .map(([day, v]) => ({ day, upBytes: v.up, downBytes: v.down }))
      .sort((a, b) => (a.day < b.day ? -1 : 1));
    return c.json({ userId, days, series });
  });

  // GET /traffic/hourly?userId=&hours= — one user's per-hour series (recent)
  routes.get("/traffic/hourly", (c) => {
    const userId = c.req.query("userId");
    if (!userId) return c.json({ error: "缺少 userId" }, 400);
    const hours = Math.min(Math.max(Number(c.req.query("hours") ?? 48), 1), 24 * 30);
    const since = new Date(Date.now() - hours * 3600_000).toISOString();
    const rows = getDb()
      .select()
      .from(trafficSamples)
      .where(and(eq(trafficSamples.userId, userId), gte(trafficSamples.hourStart, since)))
      .all();
    const series = rows
      .map((r) => ({
        hourStart: r.hourStart,
        upBytes: r.upBytes,
        downBytes: r.downBytes,
      }))
      .sort((a, b) => (a.hourStart < b.hourStart ? -1 : 1));
    return c.json({ userId, hours, series });
  });

  // ---- user detail / quota ------------------------------------------------------

  // GET /users/:id/traffic — user detail bundle: usage, quota, series, devices
  routes.get("/users/:id/traffic", (c) => {
    const db = getDb();
    const userId = c.req.param("id");
    const [user] = db.select().from(users).where(eq(users.id, userId)).all();
    if (!user) return c.json({ error: "用户不存在" }, 404);

    const usage = quotaUsage(user);
    // 30d daily series
    const since = daysAgoIso(30);
    const rows = db
      .select({ day: trafficSamples.day, up: trafficSamples.upBytes, down: trafficSamples.downBytes })
      .from(trafficSamples)
      .where(and(eq(trafficSamples.userId, userId), gte(trafficSamples.hourStart, since)))
      .all();
    const byDay = new Map<string, { up: number; down: number }>();
    for (const r of rows) {
      const cur = byDay.get(r.day) ?? { up: 0, down: 0 };
      cur.up += r.up;
      cur.down += r.down;
      byDay.set(r.day, cur);
    }
    const daily = [...byDay.entries()]
      .map(([day, v]) => ({ day, upBytes: v.up, downBytes: v.down }))
      .sort((a, b) => (a.day < b.day ? -1 : 1));

    // devices seen on servers this user has inbounds on
    const membershipInboundIds = new Set(
      db.select().from(userInbound).all().filter((l) => l.userId === userId).map((l) => l.inboundId),
    );
    const serverIds = [...new Set(
      db.select().from(inbounds).all().filter((i) => membershipInboundIds.has(i.id)).map((i) => i.serverId),
    )];
    const deviceRows = serverIds.flatMap((sid) =>
      db.select().from(devices).where(eq(devices.serverId, sid)).all(),
    );

    return c.json({
      user: { id: user.id, username: user.username, enabled: user.enabled, quotaBytes: user.quotaBytes, quotaReset: user.quotaReset, expiresAt: user.expiresAt },
      usage,
      usageLabel: fmtBytes(usage.usedBytes),
      quotaLabel: user.quotaBytes > 0 ? fmtBytes(user.quotaBytes) : null,
      daily,
      devices: deviceRows.map((d) => ({ id: d.id, serverId: d.serverId, ip: d.ip, alias: d.alias, lastSeenAt: d.lastSeenAt })),
    });
  });

  // POST /users/:id/unblock — lift quota/expiry block, restart quota window
  routes.post("/users/:id/unblock", async (c) => {
    const userId = c.req.param("id");
    const r = await unblockUser(userId);
    recordAudit({
      actor: actorFrom(c),
      action: "user.unblock",
      target: `user:${userId}`,
      detail: r.ok ? "解除配额/到期禁用，配额周期重新计算，配置已重新下发" : `解除失败：${r.error ?? "?"}`,
      ip: ipOf(c),
    });
    return r.ok ? c.json({ ok: true }) : c.json({ ok: false, error: r.error }, 422);
  });

  // GET /users/:id/quota-history
  routes.get("/users/:id/quota-history", (c) => {
    const userId = c.req.param("id");
    const [user] = getDb().select().from(users).where(eq(users.id, userId)).all();
    if (!user) return c.json({ error: "用户不存在" }, 404);
    return c.json({ events: quotaHistory(userId) });
  });

  // POST /quota/enforce — manual trigger of the enforcement sweep
  routes.post("/quota/enforce", async (c) => {
    const r = await enforceQuotas();
    recordAudit({
      actor: actorFrom(c),
      action: "quota.enforce",
      target: null,
      detail: `手动配额检查：检查 ${r.checked}，禁用 ${r.disabled.length}，错误 ${r.errors.length}`,
      ip: ipOf(c),
    });
    return c.json({ ok: true, ...r });
  });

  // ---- server metrics ------------------------------------------------------------

  // GET /servers/:id/metrics?hours=N — recent samples (chart-ready)
  routes.get("/servers/:id/metrics", (c) => {
    const serverId = c.req.param("id");
    const hours = Math.min(Math.max(Number(c.req.query("hours") ?? 24), 1), 24 * 7);
    const since = new Date(Date.now() - hours * 3600_000).toISOString();
    const rows = getDb()
      .select()
      .from(serverMetrics)
      .where(and(eq(serverMetrics.serverId, serverId), gte(serverMetrics.sampledAt, since)))
      .all();
    const series = rows
      .map((r) => ({
        sampledAt: r.sampledAt,
        cpuPercent: r.cpuPercent,
        load1: r.load1,
        memTotal: r.memTotal,
        memUsed: r.memUsed,
        diskTotal: r.diskTotal,
        diskUsed: r.diskUsed,
        netRxBps: r.netRxBps,
        netTxBps: r.netTxBps,
      }))
      .sort((a, b) => (a.sampledAt < b.sampledAt ? -1 : 1));
    const cur = metricsStatus(serverId);
    return c.json({ serverId, hours, series, lastSample: cur });
  });

  // GET /servers/:id/stats-status — traffic sampler status
  routes.get("/servers/:id/stats-status", (c) => {
    const serverId = c.req.param("id");
    return c.json({ serverId, sampler: samplerStatus(serverId) });
  });

  return routes;
}
