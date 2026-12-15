/**
 * Log viewing & retrieval routes (stage 7, HYPE-88).
 *
 *  GET  /api/logs/status?serverId=…          collector + storage status
 *  GET  /api/logs/recent?serverId=…&level=…  latest stored entries (history search)
 *  GET  /api/logs?serverId=…&beforeId=…      older pages (cursor walks back)
 *  GET  /api/logs/files?serverId=…           rolling day files on disk
 *  GET  /api/servers/:id/log-level           configured sing-box log level
 *  PUT  /api/servers/:id/log-level           set level + re-apply config (audited)
 *
 * Realtime tail rides the WS endpoint /api/ws/logs/:serverId (upgrade
 * handled in server.ts, same session cookie auth as the REST API).
 */
import { Hono } from "hono";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { servers } from "../db/schema";
import { actorFrom, recordAudit } from "../lib/audit";
import { ipOf } from "./route-helpers";
import { isLocalInstanceId } from "../lib/local-instance";
import {
  activeLogFile,
  getLogLevel,
  logStoreStatus,
  pruneLogs,
  queryLogs,
  setLogLevel,
} from "../lib/logstore";
import {
  allCollectorStates,
  collectorState,
  logStatus,
  startCollector,
  stopCollector,
} from "../lib/logcollector";
import { logClientCount } from "../lib/loghub";

const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

const levelQuery = z
  .string()
  .optional()
  .transform((v) =>
    v
      ? v
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter((s): s is (typeof LOG_LEVELS)[number] => (LOG_LEVELS as readonly string[]).includes(s))
      : undefined,
  );

export function logRoutes() {
  const routes = new Hono();

  // GET /logs/status — collector + storage for one (or every) server
  routes.get("/logs/status", (c) => {
    const serverId = c.req.query("serverId");
    if (!serverId) {
      return c.json({ collectors: allCollectorStates() });
    }
    return c.json({ serverId, ...logStatus(serverId), store: logStoreStatus(serverId), wsClients: logClientCount(serverId) });
  });

  // GET /logs/history — newest page of stored entries matching the filters
  const historyHandler = (c: { req: { query(name: string): string | undefined } }) => {
    const serverId = c.req.query("serverId");
    if (!serverId) return { serverId: null as string | null };
    const levels = levelQuery.safeParse(c.req.query("level"));
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 500), 1), 1000);
    return {
      serverId,
      level: levels.success ? levels.data : undefined,
      q: c.req.query("q") || undefined,
      from: c.req.query("from") || undefined,
      to: c.req.query("to") || undefined,
      limit,
    };
  };
  routes.get("/logs/history", (c) => {
    const parsed = historyHandler(c);
    if (!parsed.serverId) return c.json({ error: "缺少 serverId" }, 400);
    const page = queryLogs({
      serverId: parsed.serverId,
      level: parsed.level,
      q: parsed.q,
      from: parsed.from,
      to: parsed.to,
      limit: parsed.limit,
    });
    return c.json({ serverId: parsed.serverId, ...page });
  });

  // GET /logs — older pages (cursor pagination into the past)
  routes.get("/logs", (c) => {
    const serverId = c.req.query("serverId");
    if (!serverId) return c.json({ error: "缺少 serverId" }, 400);
    const levels = levelQuery.safeParse(c.req.query("level"));
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 500), 1), 1000);
    const rawBefore = Number(c.req.query("beforeId") ?? "");
    const beforeId = Number.isFinite(rawBefore) && rawBefore > 0 ? rawBefore : undefined;
    const page = queryLogs({
      serverId,
      level: levels.success ? levels.data : undefined,
      q: c.req.query("q") || undefined,
      from: c.req.query("from") || undefined,
      to: c.req.query("to") || undefined,
      limit,
      beforeId,
    });
    return c.json({ serverId, ...page });
  });

  // GET /logs/files — rolling day files for one server
  routes.get("/logs/files", (c) => {
    const serverId = c.req.query("serverId");
    if (!serverId) return c.json({ error: "缺少 serverId" }, 400);
    const store = logStoreStatus(serverId);
    return c.json({
      serverId,
      activeFile: activeLogFile(serverId).replace(/\\/g, "/"),
      rows: store.rows,
      files: store.files,
    });
  });

  // POST /logs/prune — enforce retention now (manual trigger)
  routes.post("/logs/prune", (c) => {
    const result = pruneLogs();
    recordAudit({
      actor: actorFrom(c),
      action: "logs.prune",
      target: "logs",
      detail: `手动清理：删除 ${result.rows} 条 SQL 记录、${result.files} 个滚动文件`,
      ip: ipOf(c),
    });
    return c.json({ ok: true, ...result });
  });

  return routes;
}

// ---------- per-server log level ------------------------------------------------

export function serverLogRoutes() {
  const routes = new Hono();

  // GET /servers/:id/log-level — configured level + collector state
  routes.get("/servers/:id/log-level", (c) => {
    const serverId = c.req.param("id");
    return c.json({
      serverId,
      level: getLogLevel(serverId),
      collector: collectorState(serverId),
    });
  });

  // PUT /servers/:id/log-level — persist + re-apply through the pipeline
  // (id "local" is the panel instance: level lives in the settings table)
  routes.put("/servers/:id/log-level", async (c) => {
    const serverId = c.req.param("id");
    const [server] = getDb().select().from(servers).where(eq(servers.id, serverId)).all();
    if (!server && !isLocalInstanceId(serverId)) {
      return c.json({ error: "服务器不存在" }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ level: z.enum(LOG_LEVELS) }).safeParse(body);
    if (!parsed.success) {
      return c.json({ error: `日志级别需为 ${LOG_LEVELS.join(" / ")}` }, 400);
    }
    const level = parsed.data.level;
    const previous = getLogLevel(serverId);
    if (level === previous) {
      return c.json({ ok: true, level, changed: false });
    }

    setLogLevel(serverId, level);
    recordAudit({
      actor: actorFrom(c),
      action: "logs.level",
      target: `server:${serverId}`,
      detail: `sing-box 日志级别 ${previous} → ${level}（触发配置重新应用）`,
      ip: ipOf(c),
    });

    // Re-apply through the normal pipeline so the running core picks the
    // new level up; on failure roll the DB value back and report.
    const apply = await applyWithLevel(serverId);
    if (!apply.ok) {
      setLogLevel(serverId, previous);
      return c.json({ ok: false, error: apply.error }, 422);
    }
    return c.json({ ok: true, level, changed: true, applied: true });
  });

  // POST /servers/:id/log-collector/start|stop — collector lifecycle
  routes.post("/servers/:id/log-collector/start", (c) => {
    const serverId = c.req.param("id");
    startCollector(serverId);
    return c.json({ ok: true, collector: collectorState(serverId) });
  });
  routes.post("/servers/:id/log-collector/stop", (c) => {
    const serverId = c.req.param("id");
    stopCollector(serverId);
    return c.json({ ok: true, collector: collectorState(serverId) });
  });

  return routes;
}

/**
 * Apply the rendered config with the new log level: remote servers go
 * through the remote pipeline, local through the local supervisor.
 */
async function applyWithLevel(
  serverId: string,
): Promise<{ ok: boolean; error?: string }> {
  const [server] = getDb().select().from(servers).where(eq(servers.id, serverId)).all();
  if (!server && !isLocalInstanceId(serverId)) return { ok: false, error: "服务器不存在" };
  // HYPE-106: SSH rows re-deploy over SSH; the panel instance (no row) and
  // any legacy type='local' row (pre-migration DB) use the local pipeline.
  if (server?.type === "ssh") {
    const { remoteDeploy } = await import("../singbox/remote-deploy");
    const result = await remoteDeploy(server);
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  }
  const { applyLocal } = await import("../singbox/apply");
  const result = await applyLocal(serverId, {
    kind: "apply",
    summary: `日志级别调整为 ${getLogLevel(serverId)}`,
  });
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}
