import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { desc, and, gte, lte, like, eq, sql } from "drizzle-orm";
import { getDb } from "../db";
import {
  servers,
  inbounds,
  users,
  userInbound,
  configState,
  auditLogs,
  configRevisions,
} from "../db/schema";
import { actorFrom, recordAudit } from "../lib/audit";
import { newId } from "../lib/auth";
import { encrypt, decrypt } from "../lib/crypto";
import { openSecret } from "../lib/server-secrets";
import { configDiff } from "../lib/diff";
import {
  sealSecret,
  type ServerAuthMode,
} from "../lib/server-secrets";
import {
  listRevisions,
  getRevision,
  revisionMaskedJson,
  revisionPlainJson,
  snapshotRevision,
} from "../singbox/revisions";
import { applyLocal, localLogLevel, renderLocalSnapshot, renderForServer, currentConfig } from "../singbox/apply";
import { isLocalInstanceId, LOCAL_SERVER_ID } from "../lib/local-instance";

/**
 * Config safety-net routes (stage 3):
 *  - config revision list / detail / diff / reveal / rollback
 *  - audit log query with pagination + action/time filters
 *  - full config export / import (disaster-recovery backup)
 */

function ipOf(c: { req: { header(name: string): string | undefined } }): string | null {
  return c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
}

// ---------- config revisions ---------------------------------------------------

export function revisionRoutes() {
  const routes = new Hono();

  // GET /api/servers/:id/revisions — snapshot list (metadata only)
  routes.get("/servers/:id/revisions", (c) => {
    const serverId = c.req.param("id");
    const limit = Number(c.req.query("limit") ?? 100);
    const rows = listRevisions(serverId, limit);
    return c.json(
      rows.map((r) => ({
        rev: r.rev,
        kind: r.kind,
        summary: r.summary,
        rollbackToRev: r.rollbackToRev,
        panelUsername: r.panelUsername,
        createdAt: r.createdAt,
      })),
    );
  });

  // GET /api/servers/:id/revisions/:rev — masked full JSON of one snapshot
  routes.get("/servers/:id/revisions/:rev", (c) => {
    const serverId = c.req.param("id");
    const rev = Number(c.req.param("rev"));
    const row = getRevision(serverId, rev);
    if (!row) return c.json({ error: "版本不存在" }, 404);
    const masked = revisionMaskedJson(serverId, rev);
    return c.json({
      rev: row.rev,
      kind: row.kind,
      summary: row.summary,
      rollbackToRev: row.rollbackToRev,
      panelUsername: row.panelUsername,
      createdAt: row.createdAt,
      json: masked ? JSON.parse(masked) : null,
    });
  });

  // POST /api/servers/:id/revisions/diff {before, after} — masked diff
  routes.post("/servers/:id/revisions/diff", async (c) => {
    const serverId = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { before?: number; after?: number };
    const before = Number(body.before);
    const after = Number(body.after);
    if (!Number.isInteger(before) || !Number.isInteger(after)) {
      return c.json({ error: "before/after 必须是版本号" }, 400);
    }
    const beforeJson = revisionMaskedJson(serverId, before);
    const afterJson = revisionMaskedJson(serverId, after);
    if (beforeJson === null || afterJson === null) {
      return c.json({ error: "版本不存在" }, 404);
    }
    const diff = configDiff(beforeJson, afterJson);
    return c.json({ before, after, ...diff });
  });

  // POST /api/servers/:id/revisions/:rev/reveal — audited plaintext access
  routes.post("/servers/:id/revisions/:rev/reveal", (c) => {
    const serverId = c.req.param("id");
    const rev = Number(c.req.param("rev"));
    const plain = revisionPlainJson(serverId, rev);
    if (plain === null) return c.json({ error: "版本不存在" }, 404);
    recordAudit({
      actor: actorFrom(c),
      action: "config.revision.reveal",
      target: `server:${serverId}`,
      detail: `查看配置版本 r${rev} 的明文（含凭证）`,
      ip: ipOf(c),
    });
    return c.json({ rev, json: JSON.parse(plain) });
  });

  // POST /api/servers/:id/revisions/:rev/rollback — snapshot -> check -> apply
  routes.post("/servers/:id/revisions/:rev/rollback", async (c) => {
    const serverId = c.req.param("id");
    const rev = Number(c.req.param("rev"));
    const target = getRevision(serverId, rev);
    if (!target) return c.json({ error: "版本不存在" }, 404);

    const plain = revisionPlainJson(serverId, rev);
    if (!plain) return c.json({ error: "快照解密失败（主密钥是否变更？）" }, 500);

    // 1. snapshot the current DB state first (pre-rollback history entry)
    let preState: string;
    let preSummary: string;
    try {
      // HYPE-106: the local instance has no servers row — its pre-rollback
      // snapshot comes from the applied file (the render pipeline for it
      // needs inbounds/users, which the remote render path would miss).
      if (isLocalInstanceId(serverId)) throw new Error("local uses applied file");
      const rendered = renderForServer(serverId);
      preState = rendered.json;
      preSummary = "回滚前自动快照";
    } catch (e) {
      // render may fail on a broken DB state — fall back to the applied file
      const applied = currentConfig(serverId);
      if (!applied) {
        return c.json(
          { ok: false, error: `当前状态无法渲染且无已应用配置：${(e as Error).message}` },
          422,
        );
      }
      preState = applied;
      preSummary = "回滚前自动快照（渲染失败，取已应用文件）";
    }
    snapshotRevision({
      serverId,
      renderedJson: preState,
      kind: "apply",
      summary: preSummary,
      panelUserId: null,
      panelUsername: "system",
    });

    // 2. run the restored JSON through the normal pipeline
    const result = await applyLocal(serverId, {
      forcedConfig: plain,
      kind: "rollback",
      summary: `回滚到 r${rev}`,
      actor: actorFrom(c),
    });

    if (!result.ok) {
      return c.json(
        { ok: false, stage: result.stage, error: result.error, warnings: result.warnings ?? [] },
        422,
      );
    }
    recordAudit({
      actor: actorFrom(c),
      action: "config.rollback",
      target: `server:${serverId}`,
      detail: `已回滚到版本 r${rev}（恢复的配置已应用并生效）`,
      ip: ipOf(c),
    });
    return c.json({ ok: true, restoredRev: rev, warnings: result.warnings });
  });

  return routes;
}

// ---------- audit log query ----------------------------------------------------

export function auditQueryRoutes() {
  const routes = new Hono();

  // GET /api/audit — paginated + filtered audit trail
  routes.get("/audit", (c) => {
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50), 1), 200);
    const page = Math.max(Number(c.req.query("page") ?? 1), 1);
    const action = c.req.query("action")?.trim();
    const from = c.req.query("from");
    const to = c.req.query("to");
    const q = c.req.query("q")?.trim();

    const conds = [];
    if (action) conds.push(like(auditLogs.action, `${action}%`));
    if (from) conds.push(gte(auditLogs.createdAt, from));
    if (to) conds.push(lte(auditLogs.createdAt, to));
    if (q) {
      const like = `%${q}%`;
      conds.push(
        sql`(${auditLogs.target} LIKE ${like} OR ${auditLogs.detail} LIKE ${like} OR ${auditLogs.panelUsername} LIKE ${like})`,
      );
    }
    const where = conds.length ? and(...conds) : undefined;

    const db = getDb();
    const base = db.select().from(auditLogs);
    const rows = (where ? base.where(where) : base)
      .orderBy(desc(auditLogs.createdAt))
      .limit(limit)
      .offset((page - 1) * limit)
      .all();
    const [countRow] = db
      .select({ count: sql<number>`count(*)` })
      .from(auditLogs)
      .where(where)
      .all();
    return c.json({ items: rows, total: countRow?.count ?? 0, page, limit });
  });

  // GET /api/audit/actions — distinct action prefixes for the filter dropdown
  routes.get("/audit/actions", (c) => {
    const rows = getDb().selectDistinct({ action: auditLogs.action }).from(auditLogs).all();
    const prefixes = [...new Set(rows.map((r) => r.action.split(".")[0]))].sort();
    return c.json(prefixes);
  });

  return routes;
}

// ---------- export / import ----------------------------------------------------

const EXPORT_VERSION = 1;

const importedInbound = z.object({
  serverName: z.string().min(1).default("本地 sing-box"),
  tag: z.string().min(1).max(64),
  type: z.enum(["vless", "hysteria2"]),
  listen: z.string().default("::"),
  listenPort: z.number().int().min(1).max(65535),
  enabled: z.boolean().default(true),
  config: z.record(z.string(), z.unknown()),
});

const importedUser = z.object({
  username: z.string().min(1).max(64),
  note: z.string().max(500).nullable().optional(),
  enabled: z.boolean().default(true),
  quotaBytes: z.number().int().min(0).default(0),
  quotaReset: z.enum(["none", "daily", "monthly"]).default("none"),
  expiresAt: z.string().nullable().optional(),
  memberships: z
    .array(
      z.object({
        serverName: z.string().optional(),
        inboundTag: z.string(),
        credential: z.object({ uuid: z.string().optional(), password: z.string().optional() }),
      }),
    )
    .default([]),
});

const importPayload = z.object({
  version: z.literal(EXPORT_VERSION),
  exportedAt: z.string(),
  mode: z.enum(["merge", "replace"]).default("merge"),
  servers: z
    .array(
      z.object({
        name: z.string().min(1).max(100),
        // HYPE-106: backup files may still carry type='local' (accepted,
        // then skipped on import); new exports only contain SSH rows.
        type: z.enum(["local", "ssh"]).default("ssh"),
        publicHost: z.string().default("127.0.0.1"),
        host: z.string().nullable().optional(),
        port: z.number().int().nullable().optional(),
        username: z.string().nullable().optional(),
        authMode: z.enum(["ssh-config", "password", "private-key"]).default("ssh-config"),
        /** Optional stored SSH credential — re-encrypted with THIS panel's key on import. */
        secret: z
          .object({
            password: z.string().max(1000).optional(),
            privateKey: z.string().max(64_000).optional(),
            passphrase: z.string().max(1000).optional(),
          })
          .optional()
          .nullable(),
        notes: z.string().nullable().optional(),
      }),
    )
    .default([]),
  inbounds: z.array(importedInbound).default([]),
  users: z.array(importedUser).default([]),
});

export function backupRoutes() {
  const routes = new Hono();

  // GET /api/safety/backup/export — full JSON backup (REAL secrets, audited)
  routes.get("/safety/backup/export", (c) => {
    const db = getDb();
    const serverRows = db.select().from(servers).orderBy(servers.createdAt).all();
    const inboundRows = db.select().from(inbounds).orderBy(inbounds.createdAt).all();
    const userRows = db.select().from(users).orderBy(users.createdAt).all();
    const links = db.select().from(userInbound).all();
    const serverById = new Map(serverRows.map((s) => [s.id, s]));

    const payload = {
      version: EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      mode: "merge" as const,
      servers: serverRows.map((s) => {
        let secret: Record<string, unknown> | null = null;
        if (s.secretEnc) {
          try {
            secret = openSecret(s.secretEnc) as Record<string, unknown>;
          } catch {
            secret = null; // undecryptable (master key mismatch) — skip
          }
        }
        return {
          name: s.name,
          type: s.type as "local" | "ssh",
          publicHost: s.publicHost,
          host: s.host,
          port: s.port,
          username: s.username,
          authMode: s.authMode as "ssh-config" | "password" | "private-key",
          secret,
          notes: s.notes,
        };
      }),
      inbounds: inboundRows.map((i) => ({
        // HYPE-106: inbounds on the local instance (no servers row) export
        // under the canonical local name so replace-import re-attaches them
        // to the local pipeline instead of falling back to an SSH row.
        serverName: isLocalInstanceId(i.serverId)
          ? "本地 sing-box"
          : serverById.get(i.serverId)?.name ?? "本地 sing-box",
        tag: i.tag,
        type: i.type as "vless" | "hysteria2",
        listen: i.listen,
        listenPort: i.listenPort,
        enabled: i.enabled,
        // real values — this file is the restore source
        config: i.config as Record<string, unknown>,
      })),
      users: userRows.map((u) => ({
        username: u.username,
        note: u.note,
        enabled: u.enabled,
        quotaBytes: u.quotaBytes,
        quotaReset: u.quotaReset as "none" | "daily" | "monthly",
        expiresAt: u.expiresAt,
        memberships: links
          .filter((l) => l.userId === u.id)
          .map((l) => {
            const inb = inboundRows.find((i) => i.id === l.inboundId);
            let credential: { uuid?: string; password?: string } = {};
            try {
              credential = JSON.parse(decrypt(l.credential));
            } catch {
              /* leave empty — credential lost */
            }
            return {
              serverName: inb ? (serverById.get(inb.serverId)?.name ?? "本地 sing-box") : undefined,
              inboundTag: inb?.tag ?? "?",
              credential,
            };
          })
          .filter((m) => m.inboundTag !== "?"),
      })),
    };

    recordAudit({
      actor: actorFrom(c),
      action: "backup.export",
      target: "backup:all",
      detail: `导出备份：${serverRows.length} 服务器 / ${inboundRows.length} 入站 / ${userRows.length} 用户（含明文凭证）`,
      ip: ipOf(c),
    });

    const filename = `totoro-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    c.header("content-disposition", `attachment; filename="${filename}"`);
    return c.json(payload);
  });

  // POST /api/safety/backup/import — merge-or-replace restore (validated), audited.
  // Applying the imported state still goes through the explicit apply pipeline.
  routes.post("/safety/backup/import", zValidator("json", importPayload), async (c) => {
    const body = c.req.valid("json");
    const db = getDb();
    const actor = actorFrom(c);
    const mode = body.mode ?? "merge";

    if (mode === "replace") {
      db.delete(userInbound).run();
      db.delete(users).run();
      db.delete(inbounds).run();
      db.delete(configRevisions).run();
      db.delete(configState).run();
      db.delete(servers).run();
      // HYPE-106: no local servers row is recreated — the local instance
      // is a runtime concept; imported inbounds whose server cannot be
      // matched below fall back to the first imported SSH server.
    }

    // --- servers: upsert by name (SSH remotes only; legacy type='local'
    // entries in an import file are skipped) ---
    const serverIdByName = new Map<string, string>();
    for (const s of db.select().from(servers).all()) serverIdByName.set(s.name, s.id);
    for (const s of body.servers) {
      if (s.type !== "ssh") continue;
      const existingId = serverIdByName.get(s.name);
      // stored SSH credentials are re-sealed with this panel's master key
      const validated =
        s.authMode !== "ssh-config" && s.secret
          ? ((): { authMode: ServerAuthMode; secretEnc: string | null; secretFingerprint: string | null } | null => {
              const mode = s.authMode as ServerAuthMode;
              const material =
                mode === "password"
                  ? s.secret!.password
                    ? { password: s.secret!.password }
                    : null
                  : s.secret!.privateKey
                    ? s.secret!.passphrase
                      ? { privateKey: s.secret!.privateKey, passphrase: s.secret!.passphrase }
                      : { privateKey: s.secret!.privateKey }
                    : null;
              return material ? sealSecret(material) : null;
            })()
          : null;
      const credCols = validated
        ? { authMode: validated.authMode, secretEnc: validated.secretEnc, secretFingerprint: validated.secretFingerprint }
        : { authMode: s.authMode, secretEnc: null, secretFingerprint: null };
      if (existingId) {
        db.update(servers)
          .set({
            type: s.type,
            publicHost: s.publicHost,
            host: s.host ?? null,
            port: s.port ?? null,
            username: s.username ?? null,
            ...credCols,
            notes: s.notes ?? null,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(servers.id, existingId))
          .run();
      } else {
        const id = newId();
        db.insert(servers)
          .values({
            id,
            name: s.name,
            type: s.type,
            publicHost: s.publicHost,
            host: s.host ?? null,
            port: s.port ?? null,
            username: s.username ?? null,
            ...credCols,
            notes: s.notes ?? null,
          })
          .run();
        serverIdByName.set(s.name, id);
      }
    }
    // HYPE-106: inbounds exported from the local instance (serverName
    // "本地 sing-box") re-attach to the LOCAL instance namespace; anything
    // else falls back to the first imported/known SSH server (or is skipped
    // when the panel has none; the audit line reports the counts either way).
    const LOCAL_SERVER_NAME = "本地 sing-box";
    const fallbackServerId = [...serverIdByName.values()][0] ?? null;

    // --- inbounds: upsert by (serverName, tag) ---
    const serverNameById = new Map([...serverIdByName.entries()].map(([name, id]) => [id, name]));
    const inboundIdByKey = new Map<string, string>();
    for (const i of db.select().from(inbounds).all()) {
      const sName = serverNameById.get(i.serverId) ?? "(未知服务器)";
      inboundIdByKey.set(`${sName}::${i.tag}`, i.id);
    }
    for (const i of body.inbounds) {
      const serverId =
        i.serverName === LOCAL_SERVER_NAME
          ? LOCAL_SERVER_ID
          : serverIdByName.get(i.serverName) ?? fallbackServerId;
      if (!serverId) continue;
      const key = `${i.serverName}::${i.tag}`;
      const existingId = inboundIdByKey.get(key);
      if (existingId) {
        db.update(inbounds)
          .set({
            type: i.type,
            listen: i.listen,
            listenPort: i.listenPort,
            enabled: i.enabled,
            config: i.config,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(inbounds.id, existingId))
          .run();
      } else {
        const id = newId();
        db.insert(inbounds)
          .values({
            id,
            serverId,
            tag: i.tag,
            type: i.type,
            listen: i.listen,
            listenPort: i.listenPort,
            enabled: i.enabled,
            config: i.config,
          })
          .run();
        inboundIdByKey.set(key, id);
      }
    }

    // --- users: upsert by username; memberships by (serverName?, inboundTag) ---
    for (const u of body.users) {
      let userId: string;
      const [existing] = db.select().from(users).where(eq(users.username, u.username)).all();
      if (existing) {
        userId = existing.id;
        db.update(users)
          .set({
            note: u.note ?? null,
            enabled: u.enabled,
            quotaBytes: u.quotaBytes,
            quotaReset: u.quotaReset,
            expiresAt: u.expiresAt ?? null,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(users.id, userId))
          .run();
      } else {
        userId = newId();
        db.insert(users)
          .values({
            id: userId,
            username: u.username,
            note: u.note ?? null,
            enabled: u.enabled,
            quotaBytes: u.quotaBytes,
            quotaReset: u.quotaReset,
            expiresAt: u.expiresAt ?? null,
          })
          .run();
      }
      for (const m of u.memberships) {
        // resolve inbound: prefer (serverName, tag), fall back to unique tag
        let inboundId: string | null = null;
        if (m.serverName) {
          inboundId = inboundIdByKey.get(`${m.serverName}::${m.inboundTag}`) ?? null;
        }
        if (!inboundId) {
          for (const [key, id] of inboundIdByKey) {
            if (key.endsWith(`::${m.inboundTag}`)) {
              inboundId = id;
              break;
            }
          }
        }
        if (!inboundId) continue;
        const [existingLink] = db
          .select()
          .from(userInbound)
          .where(and(eq(userInbound.userId, userId), eq(userInbound.inboundId, inboundId)))
          .all();
        const credEnc = encrypt(JSON.stringify(m.credential));
        if (existingLink) {
          db.update(userInbound).set({ credential: credEnc }).where(eq(userInbound.id, existingLink.id)).run();
        } else {
          db.insert(userInbound).values({ id: newId(), userId, inboundId, credential: credEnc }).run();
        }
      }
    }

    // snapshot (best-effort — render may fail on an incomplete import) + audit.
    // HYPE-106: the snapshot rides the LOCAL instance namespace (fixed id,
    // no servers row) via the local render path in singbox/apply.ts.
    let rev: number | null = null;
    try {
      const rendered = renderLocalSnapshot();
      rev = snapshotRevision({
        serverId: LOCAL_SERVER_ID,
        renderedJson: rendered.json,
        kind: "import",
        summary: `导入备份（${mode === "replace" ? "替换" : "合并"}模式，${body.inbounds.length} 入站 / ${body.users.length} 用户）`,
        panelUserId: actor?.id ?? null,
        panelUsername: actor?.username ?? null,
      });
    } catch {
      /* snapshot is best-effort here */
    }

    recordAudit({
      actor,
      action: "backup.import",
      target: "backup:all",
      detail: `${mode === "replace" ? "替换" : "合并"}模式导入：${body.servers.length} 服务器 / ${body.inbounds.length} 入站 / ${body.users.length} 用户（需手动应用生效）`,
      ip: ipOf(c),
    });

    return c.json({ ok: true, mode, revision: rev, applied: false });
  });

  return routes;
}
