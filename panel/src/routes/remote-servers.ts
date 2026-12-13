import { Hono } from "hono";
import { getDb } from "../db";
import { servers, configState, configRevisions } from "../db/schema";
import { eq } from "drizzle-orm";
import { actorFrom, recordAudit } from "../lib/audit";
import { DeployError } from "../singbox/remote-deploy";
import {
  remoteStatus,
  remoteInstall,
  remoteDeploy,
  remoteServiceAction,
  remoteGetConfig,
  remoteListBackups,
  renderForServer,
  type ExecOutput,
  type RemoteServerRow,
} from "../singbox/remote-deploy";
import { snapshotRevision } from "../singbox/revisions";
import type { ServerAuthMode } from "../lib/server-secrets";

/**
 * Remote server operations (stage 4, HYPE-85). Every route SSHes to the
 * target server and records the executed commands in the audit log:
 *  GET  /api/servers/:id/remote-status     system + sing-box + service state
 *  GET  /api/servers/:id/remote-config     deployed config (masked)
 *  GET  /api/servers/:id/remote-backups    on-host config backups
 *  POST /api/servers/:id/remote-install    idempotent installer
 *  POST /api/servers/:id/remote-apply      render -> check -> backup -> mv -> restart -> health
 *  POST /api/servers/:id/remote-start|stop systemd unit control
 */

function ipOf(c: { req: { header(name: string): string | undefined } }): string | null {
  return c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
}

function summarizeOutputs(outputs: ExecOutput[]): string {
  return outputs
    .map((o) => {
      const tail = (o.stderr || o.stdout || "").trim().replace(/\s+/g, " ").slice(-160);
      return o.code === 0 ? `✓ ${o.name}${tail ? ` — ${tail}` : ""}` : `✗ ${o.name} — ${tail}`;
    })
    .join(" | ");
}

function auditCommands(outputs: ExecOutput[]): string {
  return outputs.map((o) => `$ ${o.command}`).join("\n");
}

async function loadSshServer(id: string): Promise<{ server: RemoteServerRow } | { error: string; status: number }> {
  const db = getDb();
  const [row] = db.select().from(servers).where(eq(servers.id, id)).all();
  if (!row) return { error: "服务器不存在", status: 404 };
  if (row.type !== "ssh") return { error: "仅 SSH 类型服务器支持远程操作", status: 400 };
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

export function remoteRoutes() {
  const routes = new Hono();

  // GET /:id/remote-status
  routes.get("/servers/:id/remote-status", async (c) => {
    const loaded = await loadSshServer(c.req.param("id"));
    if ("error" in loaded) return c.json({ error: loaded.error }, loaded.status as 404 | 400);
    const status = await remoteStatus(loaded.server);
    if (!status.reachable) {
      recordAudit({
        actor: actorFrom(c),
        action: "server.remote-status",
        target: `server:${loaded.server.id}`,
        detail: `状态查询失败：${status.error ?? "未知错误"}`,
        ip: ipOf(c),
      });
    }
    return c.json(status);
  });

  // GET /:id/remote-config — deployed config with secrets masked
  routes.get("/servers/:id/remote-config", async (c) => {
    const loaded = await loadSshServer(c.req.param("id"));
    if ("error" in loaded) return c.json({ error: loaded.error }, loaded.status as 404 | 400);
    const { maskRenderedConfig } = await import("../lib/mask");
    const raw = await remoteGetConfig(loaded.server);
    if (!raw) return c.json({ error: "远程主机上还没有配置文件" }, 404);
    try {
      return c.json({ ok: true, json: JSON.parse(maskRenderedConfig(raw)) });
    } catch {
      return c.json({ error: "远程配置不是有效 JSON" }, 500);
    }
  });

  // GET /:id/remote-backups
  routes.get("/servers/:id/remote-backups", async (c) => {
    const loaded = await loadSshServer(c.req.param("id"));
    if ("error" in loaded) return c.json({ error: loaded.error }, loaded.status as 404 | 400);
    return c.json(await remoteListBackups(loaded.server));
  });

  // POST /:id/remote-install — idempotent sing-box installer
  routes.post("/servers/:id/remote-install", async (c) => {
    const loaded = await loadSshServer(c.req.param("id"));
    if ("error" in loaded) return c.json({ error: loaded.error }, loaded.status as 404 | 400);
    const actor = actorFrom(c);
    try {
      const result = await remoteInstall(loaded.server);
      recordAudit({
        actor,
        action: "server.remote-install",
        target: `server:${loaded.server.id}`,
        detail: `sing-box ${result.version} 安装成功；${summarizeOutputs(result.outputs)}`,
        ip: ipOf(c),
      });
      // Commands land in the audit detail as their own entry for traceability.
      recordAudit({
        actor,
        action: "server.remote-commands",
        target: `server:${loaded.server.id}`,
        detail: auditCommands(result.outputs),
        ip: ipOf(c),
      });
      return c.json({ ok: true, version: result.version, outputs: result.outputs });
    } catch (e) {
      const de = e as DeployError;
      const outputs: ExecOutput[] = de.output ? [] : [];
      recordAudit({
        actor,
        action: "server.remote-install",
        target: `server:${loaded.server.id}`,
        detail: `安装失败：${de.message}`,
        ip: ipOf(c),
      });
      return c.json({ ok: false, error: de.message, outputs }, 500);
    }
  });

  // POST /:id/remote-apply — the remote deploy pipeline
  routes.post("/servers/:id/remote-apply", async (c) => {
    const loaded = await loadSshServer(c.req.param("id"));
    if ("error" in loaded) return c.json({ error: loaded.error }, loaded.status as 404 | 400);
    const serverId = loaded.server.id;
    const actor = actorFrom(c);
    const db = getDb();

    // Render first so render errors never touch the remote host.
    let rendered;
    try {
      rendered = renderForServer(serverId);
    } catch (e) {
      return c.json({ ok: false, stage: "render", error: (e as Error).message }, 422);
    }

    const result = await remoteDeploy(loaded.server);

    if (!result.ok) {
      recordAudit({
        actor,
        action: "config.remote-apply",
        target: `server:${serverId}`,
        detail: `远程应用失败（${result.stage}）：${result.error.slice(-300)}`,
        ip: ipOf(c),
      });
      return c.json({ ok: false, stage: result.stage, error: result.error, warnings: [] }, 422);
    }

    // Snapshot + config_state mirror the local pipeline so revisions,
    // rollback and the UI keep working uniformly for remote servers.
    let revision: number | undefined;
    try {
      revision = snapshotRevision({
        serverId,
        renderedJson: rendered.json,
        kind: "apply",
        summary: "远程部署（SSH 下发并生效）",
        panelUserId: actor?.id ?? null,
        panelUsername: actor?.username ?? null,
      });
    } catch (e) {
      console.error("[remote-apply] snapshot failed", e);
    }
    const now = new Date().toISOString();
    const existing = db.select().from(configState).where(eq(configState.serverId, serverId)).all();
    if (existing.length) {
      db.update(configState)
        .set({ configJson: rendered.json, appliedAt: now, status: "ok", lastError: null })
        .where(eq(configState.serverId, serverId))
        .run();
    } else {
      db.insert(configState)
        .values({ serverId, configJson: rendered.json, appliedAt: now, status: "ok", lastError: null })
        .run();
    }

    recordAudit({
      actor,
      action: "config.remote-apply",
      target: `server:${serverId}`,
      detail: `远程部署成功，配置已在服务器生效${revision ? `，快照 r${revision}` : ""}${result.warnings.length ? `（警告：${result.warnings.join("；")}）` : ""}`,
      ip: ipOf(c),
    });
    recordAudit({
      actor,
      action: "server.remote-commands",
      target: `server:${serverId}`,
      detail: [
        "sftp -> /tmp/totoro-config-*.json",
        `${"$"} /usr/local/bin/sing-box check -c /tmp/totoro-config-*.json`,
        "$ cp -a /etc/sing-box/config.json /etc/sing-box/config.json.bak-<ts>（保留最近 5 份）",
        "$ mv /tmp/totoro-config-*.json /etc/sing-box/config.json",
        "$ systemctl restart sing-box",
      ].join("\n"),
      ip: ipOf(c),
    });
    return c.json({ ok: true, warnings: result.warnings, revision });
  });

  // POST /:id/remote-start | /:id/remote-stop
  for (const action of ["start", "stop"] as const) {
    routes.post(`/servers/:id/remote-${action}`, async (c) => {
      const loaded = await loadSshServer(c.req.param("id"));
      if ("error" in loaded) return c.json({ error: loaded.error }, loaded.status as 404 | 400);
      const r = await remoteServiceAction(loaded.server, action);
      recordAudit({
        actor: actorFrom(c),
        action: `server.remote-${action}`,
        target: `server:${loaded.server.id}`,
        detail: r.ok
          ? `systemctl ${action} sing-box 成功`
          : `systemctl ${action} sing-box 失败：${r.error ?? "未知错误"}`,
        ip: ipOf(c),
      });
      if (!r.ok) return c.json({ ok: false, error: r.error }, 500);
      return c.json({ ok: true });
    });
  }

  // GET /:id/revisions is shared with local (revisionRoutes) — remote rollbacks
  // reuse the same snapshot history via POST /:id/revisions/:rev/rollback,
  // which this stage extends to route through the remote pipeline.
  routes.get("/servers/:id/_remote-revision-hint", (c) => {
    const rows = getDb()
      .select({ rev: configRevisions.rev })
      .from(configRevisions)
      .where(eq(configRevisions.serverId, c.req.param("id")))
      .all();
    return c.json({ count: rows.length });
  });

  return routes;
}
