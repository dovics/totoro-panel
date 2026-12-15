import { Hono } from "hono";
import { getDb } from "../db";
import { servers, configState } from "../db/schema";
import { eq } from "drizzle-orm";
import { applyLocal, currentConfig, renderForServer } from "../singbox/apply";
import { remoteDeploy, renderForServer as renderForRemote } from "../singbox/remote-deploy";
import type { ServerAuthMode } from "../lib/server-secrets";
import { statusLocal, startLocal, stopLocal } from "../singbox/supervisor";
import { actorFrom, recordAudit } from "../lib/audit";
import { detectDrift, driftedServers } from "../lib/drift";
import { snapshotRevision } from "../singbox/revisions";

export function singboxRoutes() {
  const routes = new Hono();

  // GET /api/config-drift — per-server credential drift (HYPE-99). A server
  // is "drifted" when a user_inbound credential changed after its last
  // successful apply: the running sing-box may still hold the old secret.
  routes.get("/config-drift", (c) => {
    return c.json({ servers: detectDrift(), drifted: driftedServers() });
  });

  // POST /api/servers/:id/apply — render -> check -> write -> restart -> snapshot
  routes.post("/servers/:id/apply", async (c) => {
    const serverId = c.req.param("id");
    const actor = actorFrom(c);
    try {
      const result = await applyLocal(serverId, {
        kind: "apply",
        summary: "生成并应用配置",
        actor,
      });
      if (!result.ok) {
        recordAudit({
          actor,
          action: "config.apply",
          target: `server:${serverId}`,
          detail: `应用失败（${result.stage}）：${result.error}`,
          ip: c.req.header("x-forwarded-for") ?? null,
        });
        return c.json(
          { ok: false, stage: result.stage, error: result.error, warnings: result.warnings ?? [] },
          422,
        );
      }
      recordAudit({
        actor,
        action: "config.apply",
        target: `server:${serverId}`,
        detail: `应用成功${result.revision ? `，快照 r${result.revision}` : ""}${result.warnings.length ? `（警告：${result.warnings.join("；")}）` : ""}`,
        ip: c.req.header("x-forwarded-for") ?? null,
      });
      return c.json({ ok: true, warnings: result.warnings, revision: result.revision });
    } catch (e) {
      return c.json({ ok: false, stage: "render", error: (e as Error).message }, 500);
    }
  });

  // POST /api/servers/:id/sync-config — HYPE-109 one-click drift sync. Reuses
  // the HYPE-99 re-deploy pipeline (applyLocal for local servers, remoteDeploy
  // over SSH otherwise), stamps config_state on success (re-running the drift
  // check afterwards must report clean), and records the audit entry.
  routes.post("/servers/:id/sync-config", async (c) => {
    const serverId = c.req.param("id");
    const actor = actorFrom(c);
    const ip = c.req.header("x-forwarded-for") ?? null;
    const db = getDb();
    const [srv] = db.select().from(servers).where(eq(servers.id, serverId)).all();
    if (!srv) return c.json({ ok: false, stage: "render", error: "服务器不存在" }, 404);

    const isSsh = srv.type === "ssh";
    // Render first so render errors never touch a remote host.
    let rendered: { json: string; warnings: string[] } | null = null;
    try {
      rendered = isSsh ? renderForRemote(serverId) : null;
      if (!isSsh) rendered = { json: "", warnings: [] }; // applyLocal renders internally
    } catch (e) {
      recordAudit({
        actor,
        action: "config.sync",
        target: `server:${serverId}`,
        detail: `一键同步失败（render）：${(e as Error).message}`,
        ip,
      });
      return c.json({ ok: false, stage: "render", error: (e as Error).message, warnings: [] }, 422);
    }

    const summary = "一键同步下发（配置漂移处理）";
    if (isSsh) {
      const target = {
        id: srv.id,
        name: srv.name,
        host: srv.host,
        port: srv.port,
        username: srv.username,
        authMode: srv.authMode as ServerAuthMode,
        secretEnc: srv.secretEnc,
      };
      const result = await remoteDeploy(target);
      if (!result.ok) {
        recordAudit({
          actor,
          action: "config.sync",
          target: `server:${serverId}`,
          detail: `一键同步失败（${result.stage}）：${result.error?.slice(-300) ?? "未知错误"}`,
          ip,
        });
        return c.json({ ok: false, stage: result.stage, error: result.error, warnings: [] }, 422);
      }
      // Mirror the remote-apply route: snapshot + config_state stamp so the
      // drift detector clears on the next check.
      let revision: number | undefined;
      try {
        revision = snapshotRevision({
          serverId,
          renderedJson: rendered!.json,
          kind: "apply",
          summary,
          panelUserId: actor?.id ?? null,
          panelUsername: actor?.username ?? null,
        });
      } catch (e) {
        console.error("[sync-config] snapshot failed", e);
      }
      const now = new Date().toISOString();
      const existing = db.select().from(configState).where(eq(configState.serverId, serverId)).all();
      if (existing.length) {
        db.update(configState)
          .set({ configJson: rendered!.json, appliedAt: now, status: "ok", lastError: null })
          .where(eq(configState.serverId, serverId))
          .run();
      } else {
        db.insert(configState)
          .values({ serverId, configJson: rendered!.json, appliedAt: now, status: "ok", lastError: null })
          .run();
      }
      recordAudit({
        actor,
        action: "config.sync",
        target: `server:${serverId}`,
        detail: `一键同步成功（SSH 远程下发）${revision ? `，快照 r${revision}` : ""}${result.warnings.length ? `（警告：${result.warnings.join("；")}）` : ""}`,
        ip,
      });
      return c.json({ ok: true, warnings: result.warnings, revision, mode: "ssh" });
    }

    // local server: applyLocal already renders/checks/writes/restarts/snapshots
    try {
      const result = await applyLocal(serverId, { kind: "apply", summary, actor });
      if (!result.ok) {
        recordAudit({
          actor,
          action: "config.sync",
          target: `server:${serverId}`,
          detail: `一键同步失败（${result.stage}）：${result.error}`,
          ip,
        });
        return c.json(
          { ok: false, stage: result.stage, error: result.error, warnings: result.warnings ?? [] },
          422,
        );
      }
      recordAudit({
        actor,
        action: "config.sync",
        target: `server:${serverId}`,
        detail: `一键同步成功${result.revision ? `，快照 r${result.revision}` : ""}${result.warnings.length ? `（警告：${result.warnings.join("；")}）` : ""}`,
        ip,
      });
      return c.json({ ok: true, warnings: result.warnings, revision: result.revision, mode: "local" });
    } catch (e) {
      recordAudit({
        actor,
        action: "config.sync",
        target: `server:${serverId}`,
        detail: `一键同步失败：${(e as Error).message}`,
        ip,
      });
      return c.json({ ok: false, stage: "render", error: (e as Error).message, warnings: [] }, 500);
    }
  });

  // GET /api/servers/:id/config-state — last apply result + running status
  routes.get("/servers/:id/config-state", async (c) => {
    const serverId = c.req.param("id");
    const db = getDb();
    const [state] = db.select().from(configState).where(eq(configState.serverId, serverId)).all();
    return c.json({
      ...(state ?? { serverId, configJson: null, appliedAt: null, status: null, lastError: null }),
      runtime: statusLocal(serverId),
    });
  });

  // GET /api/servers/:id/config-preview — dry-run render of current DB state
  routes.get("/servers/:id/config-preview", async (c) => {
    try {
      const rendered = renderForServer(c.req.param("id"));
      return c.json({ ok: true, json: JSON.parse(rendered.json), warnings: rendered.warnings });
    } catch (e) {
      return c.json({ ok: false, error: (e as Error).message }, 422);
    }
  });

  // GET /api/servers/:id/config — last applied config file content
  routes.get("/servers/:id/config", (c) => {
    const json = currentConfig(c.req.param("id"));
    if (!json) return c.json({ error: "尚未应用过配置" }, 404);
    return c.json({ ok: true, json: JSON.parse(json) });
  });

  // POST /api/servers/:id/start | /stop — manual lifecycle (local supervisor)
  routes.post("/servers/:id/start", async (c) => {
    const serverId = c.req.param("id");
    const r = await startLocal(serverId);
    recordAudit({
      actor: actorFrom(c),
      action: "server.start",
      target: `server:${serverId}`,
      detail: r.ok ? "sing-box 进程已启动" : `启动失败：${r.error ?? "未知错误"}`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return r.ok ? c.json(r) : c.json(r, 500);
  });
  routes.post("/servers/:id/stop", (c) => {
    const serverId = c.req.param("id");
    const r = stopLocal(serverId);
    recordAudit({
      actor: actorFrom(c),
      action: "server.stop",
      target: `server:${serverId}`,
      detail: "sing-box 进程已停止",
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return c.json(r);
  });

  return routes;
}
