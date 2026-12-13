import { Hono } from "hono";
import { getDb } from "../db";
import { servers, inbounds } from "../db/schema";
import { eq } from "drizzle-orm";
import { actorFrom, recordAudit } from "../lib/audit";
import { DeployError } from "../singbox/remote-deploy";
import { remoteDeploy, type RemoteServerRow } from "../singbox/remote-deploy";
import { snapshotRevision } from "../singbox/revisions";
import type { ServerAuthMode } from "../lib/server-secrets";
import {
  fetchRemoteConfig,
  buildImportPlan,
  cachePreview,
  getPreview,
  applyImport,
  maskPlan,
  type ImportDecision,
} from "../singbox/import-client";

/**
 * Remote config import (HYPE-97). Three-step flow over an SSH server row:
 *  POST /api/servers/:id/import/preview  SSH-read the live config, parse and
 *                                        classify; returns a masked plan +
 *                                        one-time previewId (10 min TTL)
 *  POST /api/servers/:id/import/confirm  apply the user's decisions to the
 *                                        cached plan in one transaction
 *  POST /api/servers/:id/import/deploy   render from the imported rows and
 *                                        run the normal remote deploy
 *
 * The confirm step never touches SSH; the deploy step is the usual audited
 * pipeline (render -> check -> backup -> atomic swap -> restart -> health).
 */

function ipOf(c: { req: { header(name: string): string | undefined } }): string | null {
  return c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
}

async function loadSshServer(id: string): Promise<{ server: RemoteServerRow } | { error: string; status: number }> {
  const db = getDb();
  const [row] = db.select().from(servers).where(eq(servers.id, id)).all();
  if (!row) return { error: "服务器不存在", status: 404 };
  if (row.type !== "ssh") return { error: "仅 SSH 类型服务器支持配置导入", status: 400 };
  if (!row.host) return { error: "服务器未配置 SSH 主机", status: 400 };
  return {
    server: {
      id: row.id,
      name: row.name,
      host: row.host,
      port: row.port,
      username: row.username,
      authMode: row.authMode as ServerAuthMode,
      secretEnc: row.secretEnc,
    },
  };
}

export function importRoutes() {
  const routes = new Hono();

  // POST /servers/:id/import/preview
  routes.post("/servers/:id/import/preview", async (c) => {
    const loaded = await loadSshServer(c.req.param("id"));
    if ("error" in loaded) return c.json({ error: loaded.error }, loaded.status as 404 | 400);
    const serverId = loaded.server.id;
    const actor = actorFrom(c);
    try {
      const fetched = await fetchRemoteConfig(loaded.server);
      const db = getDb();
      const existingTags = db.select({ tag: inbounds.tag }).from(inbounds).where(eq(inbounds.serverId, serverId)).all().map((r) => r.tag);
      const plan = buildImportPlan(fetched);
      const entry = cachePreview(serverId, plan, fetched.configText);
      recordAudit({
        actor,
        action: "server.import-preview",
        target: `server:${serverId}`,
        detail: `读取远端配置并生成导入预览：${plan.inbounds.length} 个可导入入站，${plan.unmapped.length} 项不支持${plan.managed.managed ? "（检测到面板托管配置）" : ""}`,
        ip: ipOf(c),
      });
      return c.json({
        ok: true,
        previewId: entry.id,
        plan: maskPlan(plan),
        expiresAt: entry.createdAt + 10 * 60 * 1000,
        existingTags,
      });
    } catch (e) {
      recordAudit({
        actor,
        action: "server.import-preview",
        target: `server:${serverId}`,
        detail: `导入预览失败：${(e as Error).message}`,
        ip: ipOf(c),
      });
      return c.json({ error: `导入预览失败：${(e as Error).message}` }, 502);
    }
  });

  // GET /servers/:id/import/preview/:previewId — re-fetch a cached preview (masked)
  routes.get("/servers/:id/import/preview/:previewId", async (c) => {
    const loaded = await loadSshServer(c.req.param("id"));
    if ("error" in loaded) return c.json({ error: loaded.error }, loaded.status as 404 | 400);
    const cached = getPreview(c.req.param("previewId"), loaded.server.id);
    if (!cached) return c.json({ error: "导入预览已过期或不存在" }, 404);
    return c.json({
      ok: true,
      previewId: cached.id,
      plan: maskPlan(cached.plan),
      expiresAt: cached.createdAt + 10 * 60 * 1000,
    });
  });

  // POST /servers/:id/import/confirm
  routes.post("/servers/:id/import/confirm", async (c) => {
    const loaded = await loadSshServer(c.req.param("id"));
    if ("error" in loaded) return c.json({ error: loaded.error }, loaded.status as 404 | 400);
    const serverId = loaded.server.id;
    const actor = actorFrom(c);
    const body = await c.req.json<ImportDecision & { previewId: string }>().catch(() => null);
    if (!body?.previewId) {
      return c.json({ error: "缺少 previewId" }, 400);
    }
    if (!Array.isArray(body.importInboundIndexes)) {
      return c.json({ error: "缺少 importInboundIndexes" }, 400);
    }
    const result = await applyImport(serverId, body.previewId, body, {
      id: actor?.id ?? null,
      username: actor?.username ?? null,
    });
    recordAudit({
      actor,
      action: "server.import-confirm",
      target: `server:${serverId}`,
      detail: result.ok
        ? `导入完成：${result.importedInboundIds.length} 个入站，${result.importedUsernames.length} 个用户绑定${result.skippedUsers.length ? `；跳过 ${result.skippedUsers.join(", ")}` : ""}`
        : `导入失败：${result.error}`,
      ip: ipOf(c),
    });
    return c.json(result, result.ok ? 200 : 500);
  });

  // POST /servers/:id/import/deploy — render imported rows and deploy remotely
  routes.post("/servers/:id/import/deploy", async (c) => {
    const loaded = await loadSshServer(c.req.param("id"));
    if ("error" in loaded) return c.json({ error: loaded.error }, loaded.status as 404 | 400);
    const serverId = loaded.server.id;
    const actor = actorFrom(c);
    const body = await c.req.json<{ revisionSummary?: string }>().catch((): { revisionSummary?: string } => ({}));
    // Snapshot BEFORE deploy so rollback always has the pre-import state.
    let rev: number | null = null;
    try {
      const { renderForServer } = await import("../singbox/remote-deploy");
      const rendered = renderForServer(serverId);
      rev = snapshotRevision({
        serverId,
        renderedJson: rendered.json,
        kind: "import",
        summary: body.revisionSummary ?? "导入远端配置后首次渲染快照",
        panelUserId: actor?.id ?? null,
        panelUsername: actor?.username ?? null,
      });
    } catch {
      // empty server (nothing imported yet) — deploy will fail with its own error
    }
    try {
      const result = await remoteDeploy(loaded.server);
      recordAudit({
        actor,
        action: "server.import-deploy",
        target: `server:${serverId}`,
        detail: `导入后部署${rev ? `（快照 rev ${rev}）` : ""}：${result.ok ? "成功" : `失败于 ${result.stage} — ${result.error}`}`,
        ip: ipOf(c),
      });
      return c.json({ ...result, revision: rev }, result.ok ? 200 : 500);
    } catch (e) {
      const de = e as DeployError;
      recordAudit({
        actor,
        action: "server.import-deploy",
        target: `server:${serverId}`,
        detail: `导入后部署异常：${de.message}`,
        ip: ipOf(c),
      });
      return c.json({ ok: false, stage: "ssh", error: de.message, revision: rev }, 500);
    }
  });

  return routes;
}
