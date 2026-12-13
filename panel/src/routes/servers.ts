import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { servers, inbounds } from "../db/schema";
import { newId } from "../lib/auth";
import { actorFrom, recordAudit } from "../lib/audit";
import { sshTest } from "../lib/ssh";

/**
 * Server registry (stage 1). `type='local'` is the panel-managed local
 * sing-box used by M2a-2; `type='ssh'` servers are registered and can be
 * reach-tested, remote deploy comes in stage 4.
 */

const serverCreate = z.object({
  name: z.string().min(1).max(100),
  type: z.enum(["local", "ssh"]).default("local"),
  publicHost: z.string().min(1).default("127.0.0.1"),
  host: z.string().max(255).optional().nullable(),
  port: z.number().int().min(1).max(65535).optional().nullable(),
  username: z.string().max(100).optional().nullable(),
  authMode: z.enum(["ssh-config"]).default("ssh-config"),
  notes: z.string().max(2000).optional().nullable(),
});

const serverUpdate = serverCreate.partial().omit({ type: true });

export function serverRoutes() {
  const routes = new Hono();

  routes.get("/", async (c) => {
    const rows = getDb().select().from(servers).orderBy(servers.createdAt).all();
    return c.json(rows);
  });

  routes.post("/", zValidator("json", serverCreate), async (c) => {
    const body = c.req.valid("json");
    const db = getDb();
    if (db.select().from(servers).where(eq(servers.name, body.name)).all().length) {
      return c.json({ error: `服务器名称 ${body.name} 已存在` }, 409);
    }
    if (body.type === "ssh" && !body.host) {
      return c.json({ error: "SSH 服务器必须填写主机（别名或 IP）" }, 400);
    }
    const [row] = await db
      .insert(servers)
      .values({ id: newId(), ...body })
      .returning();
    recordAudit({
      actor: actorFrom(c),
      action: "server.create",
      target: `server:${row.id}`,
      detail: `name=${row.name} type=${row.type} host=${row.host ?? "-"} port=${row.port ?? "-"}`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return c.json(row, 201);
  });

  routes.patch("/:id", zValidator("json", serverUpdate), async (c) => {
    const db = getDb();
    const [row] = await db
      .update(servers)
      .set({ ...c.req.valid("json"), updatedAt: new Date().toISOString() })
      .where(eq(servers.id, c.req.param("id")))
      .returning()
      .all();
    if (!row) return c.json({ error: "服务器不存在" }, 404);
    recordAudit({
      actor: actorFrom(c),
      action: "server.update",
      target: `server:${row.id}`,
      detail: `name=${row.name}`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return c.json(row);
  });

  routes.delete("/:id", async (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const [row] = db.select().from(servers).where(eq(servers.id, id)).all();
    if (!row) return c.json({ error: "服务器不存在" }, 404);
    if (row.type === "local") {
      return c.json({ error: "本地服务器条目不可删除" }, 400);
    }
    const inboundsCount = db
      .select({ id: inbounds.id })
      .from(inbounds)
      .where(eq(inbounds.serverId, id))
      .all();
    if (inboundsCount.length) {
      return c.json({ error: "该服务器下仍有入站（节点），先删除它们" }, 409);
    }
    db.delete(servers).where(eq(servers.id, id)).run();
    // stage 7: drop log artifacts with the server (files + SQL rows)
    try {
      const { purgeLogs } = await import("../lib/logstore");
      const { stopCollector } = await import("../lib/logcollector");
      const { clearLogHub } = await import("../lib/loghub");
      stopCollector(id);
      clearLogHub(id);
      purgeLogs(id);
    } catch {
      /* best effort */
    }
    recordAudit({
      actor: actorFrom(c),
      action: "server.delete",
      target: `server:${id}`,
      detail: `name=${row.name}`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return c.json({ ok: true });
  });

  // POST /:id/ssh-test — connect over SSH (ssh2) and run `uname -a`
  routes.post("/:id/ssh-test", async (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const [row] = db.select().from(servers).where(eq(servers.id, id)).all();
    if (!row) return c.json({ error: "服务器不存在" }, 404);
    if (row.type !== "ssh") {
      return c.json({ error: "仅 SSH 类型服务器支持连接测试" }, 400);
    }
    if (!row.host) return c.json({ error: "未配置 SSH 主机" }, 400);

    const result = await sshTest({
      host: row.host,
      port: row.port ?? 22,
      username: row.username ?? "root",
    });

    db.update(servers)
      .set({
        lastTestAt: new Date().toISOString(),
        lastTestOk: result.ok,
        lastTestMessage: result.ok ? (result.message ?? null) : (result.error ?? null),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(servers.id, id))
      .run();

    recordAudit({
      actor: actorFrom(c),
      action: "server.ssh-test",
      target: `server:${id}`,
      detail: result.ok ? `ok: ${result.message}` : `failed: ${result.error}`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });

    if (!result.ok) return c.json({ ok: false, error: result.error }, 502);
    return c.json({ ok: true, message: result.message });
  });

  return routes;
}
