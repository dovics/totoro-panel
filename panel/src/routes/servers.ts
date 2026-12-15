import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { servers, inbounds, devices } from "../db/schema";
import { newId } from "../lib/auth";
import { actorFrom, recordAudit } from "../lib/audit";
import { sshTest } from "../lib/ssh";
import { isLocalInstanceId } from "../lib/local-instance";
import {
  validateSecret,
  sealSecret,
  type ServerAuthMode,
} from "../lib/server-secrets";
import {
  bootstrapState,
  bootstrapServer,
  type BootstrapStep,
  type Protocol,
} from "../singbox/bootstrap";
import {
  isBootstrapping,
  startBootstrap,
  recordBootstrapStep,
  finishBootstrap,
  bootstrapProgress,
} from "../lib/progress";

/**
 * Server registry (stage 1). All rows are remote SSH servers; the
 * panel-local sing-box is a runtime instance (lib/local-instance.ts) and
 * has no row here since HYPE-106.
 *
 * Credentials (HYPE-93): `authMode` selects 'ssh-config' (legacy local
 * OpenSSH setup), 'password' or 'private-key'. Secrets are accepted in the
 * create/update body only, sealed with AES-256-GCM before they touch the
 * database, and never returned — responses carry the masked fingerprint.
 */

const AUTH_MODES = ["ssh-config", "password", "private-key"] as const;

/** Form-shaped secret (plaintext); re-used by create and update validators. */
function secretShape() {
  return z
    .object({
      password: z.string().max(1000).optional(),
      privateKey: z.string().max(64_000).optional(),
      passphrase: z.string().max(1000).optional(),
    })
    .optional()
    .nullable();
}

const serverCreate = z.object({
  name: z.string().min(1).max(100),
  // HYPE-106: servers rows are SSH remotes only; 'local' is rejected for
  // compatibility with older clients that still send it.
  type: z.enum(["ssh"]).default("ssh"),
  publicHost: z.string().min(1).default("127.0.0.1"),
  host: z.string().max(255).optional().nullable(),
  port: z.number().int().min(1).max(65535).optional().nullable(),
  username: z.string().max(100).optional().nullable(),
  authMode: z.enum(AUTH_MODES).default("ssh-config"),
  secret: secretShape(),
  notes: z.string().max(2000).optional().nullable(),
});

const serverUpdate = z
  .object({
    name: z.string().min(1).max(100).optional(),
    publicHost: z.string().min(1).optional(),
    host: z.string().max(255).optional().nullable(),
    port: z.number().int().min(1).max(65535).optional().nullable(),
    username: z.string().max(100).optional().nullable(),
    authMode: z.enum(AUTH_MODES).optional(),
    secret: secretShape(),
    /** Explicit credential clear (back to ssh-config mode). */
    clearSecret: z.boolean().optional(),
    notes: z.string().max(2000).optional().nullable(),
  })
  .refine(
    (v) => !(v.clearSecret && v.secret && (v.secret.password || v.secret.privateKey)),
    { message: "clearSecret 与 secret 不能同时提供" },
  );

/** Response shape: secrets replaced by the masked fingerprint. */
function publicRow(row: typeof servers.$inferSelect) {
  const { secretEnc: _drop, ...rest } = row;
  return { ...rest, hasSecret: row.secretEnc != null };
}

type SecretPatch = {
  authMode?: ServerAuthMode;
  secretEnc?: string | null;
  secretFingerprint?: string | null;
};

/**
 * Resolve the credential columns for create/update from the request body.
 * `existing` is the current row (update path); undefined on create.
 */
function resolveSecretFields(
  body: {
    authMode?: ServerAuthMode;
    secret?: { password?: string; privateKey?: string; passphrase?: string } | null;
    clearSecret?: boolean;
  },
  existing?: typeof servers.$inferSelect,
): { fields: Partial<typeof servers.$inferInsert>; error?: string } {
  const currentMode = (existing?.authMode ?? "ssh-config") as ServerAuthMode;
  const mode = (body.authMode ?? currentMode) as ServerAuthMode;

  if (mode === "ssh-config") {
    return { fields: { authMode: "ssh-config", secretEnc: null, secretFingerprint: null } };
  }

  const provided = body.secret;
  const hasNewInput = !!(
    body.clearSecret === false &&
    existing?.secretEnc &&
    (body.secret === undefined || body.secret === null)
  );
  if (body.clearSecret) {
    return { fields: { authMode: "ssh-config", secretEnc: null, secretFingerprint: null } };
  }

  if (hasNewInput) {
    // Edit form left the secret blank: keep the stored one.
    return { fields: { authMode: mode } };
  }

  if (!hasNewInput && (!body.secret || (!body.secret.password && !body.secret.privateKey))) {
    // No new secret provided.
    if (!existing) {
      return { fields: { authMode: mode }, error: "请在表单中填写密码或私钥" };
    }
    if (existing.secretEnc && mode === currentMode) {
      // unchanged mode + stored secret -> keep it (update of other fields)
      return { fields: { authMode: mode } };
    }
    if (existing.secretEnc && mode !== currentMode) {
      // switching modes without new material would orphan the old secret
      return { fields: { authMode: mode }, error: "切换认证方式后请重新填写凭证" };
    }
    return { fields: { authMode: mode }, error: "请在表单中填写凭证" };
  }

  const validated = validateSecret(mode, body.secret);
  if (!validated) {
    return {
      fields: { authMode: mode },
      error: mode === "password" ? "请填写密码" : "请填写私钥",
    };
  }
  return { fields: sealSecret(validated) };
}

export function serverRoutes() {
  const routes = new Hono();

  routes.get("/", (c) => {
    const rows = getDb().select().from(servers).orderBy(servers.createdAt).all();
    return c.json(rows.map(publicRow));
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
    const { fields, error } = resolveSecretFields(body);
    if (error) return c.json({ error }, 400);
    const [row] = await db
      .insert(servers)
      .values({ id: newId(), ...body, ...fields })
      .returning();
    recordAudit({
      actor: actorFrom(c),
      action: "server.create",
      target: `server:${row.id}`,
      detail: `name=${row.name} type=${row.type} host=${row.host ?? "-"} port=${row.port ?? "-"} auth=${row.authMode}${row.secretFingerprint ? ` fingerprint=${row.secretFingerprint}` : ""}`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    if (row.secretEnc) {
      recordAudit({
        actor: actorFrom(c),
        action: "server.credential.set",
        target: `server:${row.id}`,
        detail: `认证方式=${row.authMode} 指纹=${row.secretFingerprint ?? "-"}`,
        ip: c.req.header("x-forwarded-for") ?? null,
      });
    }
    return c.json(publicRow(row), 201);
  });

  routes.patch("/:id", zValidator("json", serverUpdate), async (c) => {
    const body = c.req.valid("json");
    const db = getDb();
    const id = c.req.param("id");
    const [current] = db.select().from(servers).where(eq(servers.id, id)).all();
    if (!current) return c.json({ error: "服务器不存在" }, 404);

    const { fields, error } = resolveSecretFields(body, current);
    if (error) return c.json({ error }, 400);

    const [row] = await db
      .update(servers)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.publicHost !== undefined ? { publicHost: body.publicHost } : {}),
        ...(body.host !== undefined ? { host: body.host } : {}),
        ...(body.port !== undefined ? { port: body.port } : {}),
        ...(body.username !== undefined ? { username: body.username } : {}),
        ...(body.notes !== undefined ? { notes: body.notes } : {}),
        ...fields,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(servers.id, id))
      .returning()
      .all();
    const updated = row ?? null;
    if (!updated) return c.json({ error: "服务器不存在" }, 404);
    recordAudit({
      actor: actorFrom(c),
      action: "server.update",
      target: `server:${id}`,
      detail: `name=${updated.name}`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    if (updated.secretEnc && updated.secretEnc !== current.secretEnc) {
      recordAudit({
        actor: actorFrom(c),
        action: "server.credential.set",
        target: `server:${id}`,
        detail: `认证方式=${updated.authMode} 指纹=${updated.secretFingerprint ?? "-"}`,
        ip: c.req.header("x-forwarded-for") ?? null,
      });
    } else if (body.clearSecret) {
      recordAudit({
        actor: actorFrom(c),
        action: "server.credential.cleared",
        target: `server:${id}`,
        detail: `凭证已清除，回到 ssh-config 模式`,
        ip: c.req.header("x-forwarded-for") ?? null,
      });
    }
    return c.json(publicRow(updated));
  });

  routes.delete("/:id", async (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const [row] = db.select().from(servers).where(eq(servers.id, id)).all();
    if (!row) return c.json({ error: "服务器不存在" }, 404);
    if (row.type === "local") {
      // legacy row (pre-HYPE-106 DB not yet migrated); keep refusing so a
      // stale row cannot be deleted while it still anchors local history
      return c.json({ error: "本地服务器条目不可删除" }, 400);
    }
    if (isLocalInstanceId(id)) {
      return c.json({ error: "本机实例不是服务器条目，无法删除" }, 400);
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
    // inbounds/devices no longer cascade via FK (HYPE-106): clean up any
    // orphaned rows the server owned (guards against legacy data too).
    db.delete(inbounds).where(eq(inbounds.serverId, id)).run();
    db.delete(devices).where(eq(devices.serverId, id)).run();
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
    if (isLocalInstanceId(id)) {
      // the panel instance has no SSH remote to test (HYPE-106)
      return c.json({ error: "本机实例不支持连接测试" }, 400);
    }
    const [row] = db.select().from(servers).where(eq(servers.id, id)).all();
    if (!row) return c.json({ error: "服务器不存在" }, 404);
    if (row.type !== "ssh") {
      return c.json({ error: "仅 SSH 类型服务器支持连接测试" }, 400);
    }
    if (!row.host) return c.json({ error: "未配置 SSH 主机" }, 400);
    if (row.authMode !== "ssh-config" && !row.secretEnc) {
      return c.json({ error: "未存储凭证，请先在编辑页填写" }, 400);
    }

    const result = await sshTest({
      host: row.host,
      port: row.port ?? 22,
      username: row.username ?? "root",
      authMode: row.authMode as ServerAuthMode,
      secretEnc: row.secretEnc,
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

  // GET /:id/bootstrap-progress — live wizard progress for the UI. Sources:
  // in-memory registry while running, audit trail after a panel restart.
  routes.get("/:id/bootstrap-progress", (c) => {
    const id = c.req.param("id");
    const [row] = getDb().select().from(servers).where(eq(servers.id, id)).all();
    if (!row) return c.json({ error: "服务器不存在" }, 404);
    const progress = bootstrapProgress(id);
    return c.json({ ok: true, running: isBootstrapping(id), progress });
  });

  // POST /:id/bootstrap — one-shot wizard: default inbounds + default user
  // + render/deploy. Idempotent: existing tags/usernames are skipped, a
  // fully bootstrapped server with no deploy need returns alreadyBootstrapped.
  // Runs in the background; the wizard polls bootstrap-progress for live steps.
  routes.get("/:id/bootstrap-state", (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const [row] = db.select().from(servers).where(eq(servers.id, id)).all();
    if (!row) return c.json({ error: "服务器不存在" }, 404);
    return c.json(bootstrapState(id));
  });

  const bootstrapBody = z.object({
    protocols: z.array(z.enum(["vless", "hysteria2"])).optional(),
    vlessPort: z.number().int().min(1).max(65535).optional(),
    hy2Port: z.number().int().min(1).max(65535).optional(),
    adminUsername: z.string().min(1).max(64).optional(),
    deployAfter: z.boolean().optional(),
  });
  routes.post("/:id/bootstrap", zValidator("json", bootstrapBody), async (c) => {
    const db = getDb();
    const id = c.req.param("id");
    // HYPE-106: bootstrapping "local" manages the panel instance's namespace.
    if (!isLocalInstanceId(id)) {
      const [row] = db.select().from(servers).where(eq(servers.id, id)).all();
      if (!row) return c.json({ error: "服务器不存在" }, 404);
      if (row.type === "ssh" && !row.host) {
        return c.json({ error: "服务器未配置 SSH 主机" }, 400);
      }
    }
    const body = c.req.valid("json");
    const actor = actorFrom(c);
    const ip = c.req.header("x-forwarded-for") ?? null;

    // One bootstrap per server at a time; the wizard polls progress instead
    // of blocking on this POST.
    if (!startBootstrap(id)) {
      return c.json({ error: "该服务器已有接入向导在执行中，请等待完成" }, 409);
    }

    recordAudit({
      actor,
      action: "server.bootstrap",
      target: `server:${id}`,
      detail: `开始接入向导：protocols=[${(body.protocols ?? ["vless", "hysteria2"]).join(", ")}] username=${body.adminUsername ?? "(面板管理员)"} deployAfter=${body.deployAfter !== false}`,
      ip,
    });

    const onStep = (step: BootstrapStep) => recordBootstrapStep(id, step);
    const result = await bootstrapServer(id, body as {
      protocols?: Protocol[];
      vlessPort?: number;
      hy2Port?: number;
      adminUsername?: string;
      deployAfter?: boolean;
    }, onStep);
    finishBootstrap(id, result.ok ? undefined : (result.error ?? "未知错误"));

    // Every sub-step lands in the audit trail: bootstrap.<step> entries
    // describe what was created/skipped/failed, plus the SSH commands of
    // the remote deploy pipeline for traceability.
    for (const step of result.steps) {
      recordAudit({
        actor,
        action: `server.bootstrap.${step.step.replace(/[^a-z0-9-]/gi, "")}`,
        target: `server:${id}`,
        detail: `${step.ok ? "✓" : "✗"} ${step.detail}`,
        ip,
      });
      if (step.outputs?.length) {
        recordAudit({
          actor,
          action: "server.remote-commands",
          target: `server:${id}`,
          detail: step.outputs.map((o) => `$ ${o.command}`).join("\n"),
          ip,
        });
      }
    }
    if (!result.ok) {
      recordAudit({
        actor,
        action: "server.bootstrap",
        target: `server:${id}`,
        detail: `接入向导失败：${result.error ?? "未知错误"}（已创建的节点/用户保留，可重试或手动部署）`,
        ip,
      });
      return c.json(result, 422);
    }
    recordAudit({
      actor,
      action: "server.bootstrap",
      target: `server:${id}`,
      detail: result.alreadyBootstrapped
        ? `接入向导：全部已就绪（alreadyBootstrapped）`
        : `接入向导完成：${result.inboundIds.length} 个入站、用户 ${result.username ?? "-"}${result.revision ? `，快照 r${result.revision}` : ""}`,
      ip,
    });
    return c.json(result);
  });

  return routes;
}
