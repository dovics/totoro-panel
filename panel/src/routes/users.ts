import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { eq, inArray } from "drizzle-orm";
import { getDb } from "../db";
import { users, userInbound, inbounds, servers } from "../db/schema";
import { newId } from "../lib/auth";
import { actorFrom, recordAudit } from "../lib/audit";
import { encrypt, decrypt } from "../lib/crypto";
import { randomUUID, randomPassword } from "../singbox/generate";
import { shareLinkFor } from "../singbox/share";
import { isExpired, userTag } from "../singbox/render";
import {
  reapplyServersForCredentials,
  serversForInbounds,
  serversForUser,
  type ResyncSummary,
} from "../lib/credential-resync";

const userCreate = z.object({
  username: z.string().min(1).max(64),
  note: z.string().max(500).optional().nullable(),
  enabled: z.boolean().default(true),
  quotaBytes: z.number().int().min(0).default(0),
  quotaReset: z.enum(["none", "daily", "monthly"]).default("none"),
  /** ISO datetime string; null/omitted = never expires. */
  expiresAt: z.string().optional().nullable(),
  inboundIds: z.array(z.string()).default([]),
});

const userUpdate = userCreate.partial().omit({ inboundIds: true });

/** Credential generation per protocol. */
async function newCredential(type: string): Promise<{ uuid?: string; password?: string }> {
  if (type === "vless") return { uuid: randomUUID() };
  return { password: randomPassword() };
}

export function userRoutes() {
  const routes = new Hono();

  /**
   * Sync every server that renders this user into its config. Credentials
   * (and enable/disable) only take effect on the fleet once the server
   * config is re-applied — skipping this left client and server holding
   * different credentials (HYPE-99). Failures are surfaced so the UI can
   * show "rotated locally, server resync failed" instead of a silent fork.
   */
  async function syncUserServers(userId: string, opts: {
    actor: ReturnType<typeof actorFrom>;
    reason: string;
    ip: string | null;
  }): Promise<ResyncSummary & { errors: string[] }> {
    try {
      const r = await reapplyServersForCredentials(serversForUser(userId), {
        actor: opts.actor,
        reason: opts.reason,
        ip: opts.ip,
      });
      return {
        ...r,
        errors: r.results.filter((x) => !x.ok).map((x) => `${x.serverId}: ${x.error ?? "未知错误"}`),
      };
    } catch (e) {
      return { serverIds: [], results: [], allOk: false, errors: [(e as Error).message] };
    }
  }

  // GET /api/users?serverId=... — users with per-membership share links
  routes.get("/", async (c) => {
    const serverId = c.req.query("serverId");
    const db = getDb();
    const allUsers = db.select().from(users).orderBy(users.createdAt).all();
    const allInbounds = serverId
      ? db.select().from(inbounds).where(eq(inbounds.serverId, serverId)).all()
      : db.select().from(inbounds).all();
    const links = db.select().from(userInbound).all();
    const serverRows = db.select().from(servers).all();
    const serverById = new Map(serverRows.map((s) => [s.id, s]));
    const inbById = new Map(allInbounds.map((i) => [i.id, i]));

    const result = allUsers.map((u) => {
      const memberships = links
        .filter((l) => l.userId === u.id)
        .map((m) => {
          const inb = inbById.get(m.inboundId);
          if (!inb) return null;
          const host = serverById.get(inb.serverId)?.publicHost || "127.0.0.1";
          let uri: string | null = null;
          try {
            uri = shareLinkFor(inb, u, m.credential as string, host);
          } catch {
            uri = null;
          }
          return { inboundId: inb.id, tag: inb.tag, type: inb.type, shareLink: uri, publicHost: serverById.get(inb.serverId)?.publicHost ?? null };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      return { ...u, expired: isExpired(u), memberships };
    });
    return c.json(result);
  });

  routes.post("/", zValidator("json", userCreate), async (c) => {
    const body = c.req.valid("json");
    const db = getDb();
    if (db.select().from(users).where(eq(users.username, body.username)).all().length) {
      return c.json({ error: `用户名 ${body.username} 已存在` }, 409);
    }

    const inbRows = body.inboundIds.length
      ? db.select().from(inbounds).where(inArray(inbounds.id, body.inboundIds)).all()
      : [];
    if (inbRows.length !== body.inboundIds.length) {
      return c.json({ error: "包含无效的入站 ID" }, 400);
    }

    const userId = newId();
    db.insert(users).values({
      id: userId,
      username: body.username,
      note: body.note ?? null,
      enabled: body.enabled,
      quotaBytes: body.quotaBytes,
      quotaReset: body.quotaReset,
      expiresAt: body.expiresAt ?? null,
    }).run();

    for (const inb of inbRows) {
      db.insert(userInbound).values({
        id: newId(),
        userId,
        inboundId: inb.id,
        credential: encrypt(JSON.stringify(await newCredential(inb.type))),
      }).run();
    }
    const [row] = db.select().from(users).where(eq(users.id, userId)).all();
    recordAudit({
      actor: actorFrom(c),
      action: "user.create",
      target: `user:${userId}`,
      detail: `${body.username}（${inbRows.length} 个入站关联）`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return c.json(row, 201);
  });

  routes.patch("/:id", zValidator("json", userUpdate), async (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const [existing] = db.select().from(users).where(eq(users.id, id)).all();
    if (!existing) return c.json({ error: "用户不存在" }, 404);
    const body = c.req.valid("json");
    const [row] = await db
      .update(users)
      .set({
        ...(body.username !== undefined ? { username: body.username } : {}),
        ...(body.note !== undefined ? { note: body.note } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.quotaBytes !== undefined ? { quotaBytes: body.quotaBytes } : {}),
        ...(body.quotaReset !== undefined ? { quotaReset: body.quotaReset } : {}),
        ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(users.id, id))
      .returning()
      .all();
    if (!row) return c.json({ error: "用户不存在" }, 404);
    recordAudit({
      actor: actorFrom(c),
      action: "user.update",
      target: `user:${id}`,
      detail: `${row.username}${body.enabled !== undefined ? ` · ${row.enabled ? "启用" : "禁用"}` : ""}`, // 变更字段不携带凭证
      ip: c.req.header("x-forwarded-for") ?? null,
    });

    // HYPE-99: enable/disable changes which memberships the render includes
    // (render.ts skips disabled users) — the fleet must re-apply to match.
    let resync: { ok: boolean; serverIds: string[]; errors: string[] } | undefined;
    if (body.enabled !== undefined && body.enabled !== existing.enabled) {
      const r = await syncUserServers(id, {
        actor: actorFrom(c),
        reason: `用户 ${row.username} ${row.enabled ? "启用" : "禁用"}`,
        ip: c.req.header("x-forwarded-for") ?? null,
      });
      resync = { ok: r.allOk, serverIds: r.serverIds, errors: r.errors };
    }
    return c.json({ ...row, ...(resync ? { resync } : {}) });
  });

  routes.delete("/:id", async (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const [existing] = db.select().from(users).where(eq(users.id, id)).all();
    if (!existing) return c.json({ error: "用户不存在" }, 404);
    db.delete(users).where(eq(users.id, id)).run();
    recordAudit({
      actor: actorFrom(c),
      action: "user.delete",
      target: `user:${id}`,
      detail: existing.username,
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return c.json({ ok: true });
  });

  // PUT /:id/inbounds — rebind memberships; generates credentials for new ones
  routes.put("/:id/inbounds", async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const obj = (raw ?? {}) as Record<string, unknown>;
    const inboundIds = Array.isArray(obj.inboundIds) ? (obj.inboundIds as string[]) : null;
    if (!inboundIds) return c.json({ error: "inboundIds 必须是数组" }, 400);
    const db = getDb();
    const userId = c.req.param("id");
    const [user] = db.select().from(users).where(eq(users.id, userId)).all();
    if (!user) return c.json({ error: "用户不存在" }, 404);

    const target = inboundIds.length
      ? db.select().from(inbounds).where(inArray(inbounds.id, inboundIds)).all()
      : [];
    if (target.length !== inboundIds.length) {
      return c.json({ error: "包含无效的入站 ID" }, 400);
    }

    const existing = db.select().from(userInbound).where(eq(userInbound.userId, userId)).all();
    const existingInboundIds = new Set(existing.map((e) => e.inboundId));

    let added = 0;
    for (const inb of target) {
      if (!existingInboundIds.has(inb.id)) {
        db.insert(userInbound).values({
          id: newId(),
          userId,
          inboundId: inb.id,
          credential: encrypt(JSON.stringify(await newCredential(inb.type))),
          updatedAt: new Date().toISOString(),
        }).run();
        added += 1;
      }
    }
    let removed = 0;
    for (const row of existing) {
      if (!inboundIds.includes(row.inboundId)) {
        db.delete(userInbound).where(eq(userInbound.id, row.id)).run();
        removed += 1;
      }
    }
    recordAudit({
      actor: actorFrom(c),
      action: "user.update",
      target: `user:${userId}`,
      detail: `入站关联变更为 [${inboundIds.join(", ") || "无"}]（新增自动生成凭证）`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });

    // HYPE-99: newly added memberships carry fresh credentials the server
    // side has never seen — sync the hosting servers before answering.
    let resync: { ok: boolean; serverIds: string[]; errors: string[] } | undefined;
    if (added > 0) {
      const r = await reapplyServersForCredentials(serversForInbounds(
        target.filter((inb) => !existingInboundIds.has(inb.id)).map((inb) => inb.id),
      ), {
        actor: actorFrom(c),
        reason: `用户 ${user.username} 新增 ${added} 个入站关联`,
        ip: c.req.header("x-forwarded-for") ?? null,
      });
      resync = { ok: r.allOk, serverIds: r.serverIds, errors: r.results.filter((x) => !x.ok).map((x) => `${x.serverId}: ${x.error ?? "未知错误"}`) };
    }
    return c.json({ ok: true, ...(resync ? { resync } : {}) });
  });

  // GET /:id/share — all share links for this user
  routes.get("/:id/share", async (c) => {
    const db = getDb();
    const userId = c.req.param("id");
    const [user] = db.select().from(users).where(eq(users.id, userId)).all();
    if (!user) return c.json({ error: "用户不存在" }, 404);
    const links = db.select().from(userInbound).where(eq(userInbound.userId, userId)).all();
    const out: { inboundId: string; tag: string; shareLink: string }[] = [];
    for (const l of links) {
      const [inb] = db.select().from(inbounds).where(eq(inbounds.id, l.inboundId)).all();
      if (!inb) continue;
      const [server] = db.select().from(servers).where(eq(servers.id, inb.serverId)).all();
      const host = server?.publicHost || "127.0.0.1";
      try {
        out.push({
          inboundId: inb.id,
          tag: inb.tag,
          shareLink: shareLinkFor(inb, user, l.credential as string, host),
        });
      } catch {
        // skip unsupported protocol types
      }
    }
    return c.json(out);
  });

  // POST /:id/rotate/:inboundId — regenerate the credential for one membership
  routes.post("/:id/rotate/:inboundId", async (c) => {
    const db = getDb();
    const userId = c.req.param("id");
    const inboundId = c.req.param("inboundId");
    const target = db
      .select()
      .from(userInbound)
      .where(eq(userInbound.userId, userId))
      .all()
      .find((l) => l.inboundId === inboundId);
    if (!target) return c.json({ error: "该用户未关联此入站" }, 404);
    const [inb] = db.select().from(inbounds).where(eq(inbounds.id, inboundId)).all();
    if (!inb) return c.json({ error: "入站不存在" }, 404);
    const [user] = db.select().from(users).where(eq(users.id, userId)).all();
    const cred = await newCredential(inb.type);
    await db
      .update(userInbound)
      .set({ credential: encrypt(JSON.stringify(cred)), updatedAt: new Date().toISOString() })
      .where(eq(userInbound.id, target.id))
      .run();
    recordAudit({
      actor: actorFrom(c),
      action: "user.rotate-credential",
      target: `user:${userId}`,
      detail: `轮换 ${user.username} 在入站 ${inb.tag} 的凭证`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });

    // HYPE-99: the server hosting this inbound still runs the old credential;
    // re-apply its config right away so client and server never diverge.
    const resync = await syncUserServers(userId, {
      actor: actorFrom(c),
      reason: `轮换用户 ${user.username} 在 ${inb.tag} 的凭证`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return c.json({
      ok: true,
      resync: { ok: resync.allOk, serverIds: resync.serverIds, errors: resync.errors },
    });
  });

  return routes;
}

// test helpers
export const __userHelpers = { userTag, decrypt, newCredential };
