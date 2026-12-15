import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { servers, inbounds } from "../db/schema";
import { newId } from "../lib/auth";
import { actorFrom, recordAudit } from "../lib/audit";
import { realityKeypair, randHex } from "../singbox/generate";
import { isLocalInstanceId } from "../lib/local-instance";

const inboundType = z.enum(["vless", "hysteria2"]);

const vlessConfig = z.object({
  serverName: z.string().min(1),
  realityPrivateKey: z.string().optional(),
  realityPublicKey: z.string().optional(),
  shortIds: z.array(z.string()).default([]),
});

const hysteria2Config = z.object({
  masquerade: z.string().min(1),
  obfsPassword: z.string().min(1),
  upMbps: z.number().int().optional(),
  downMbps: z.number().int().optional(),
  tlsCert: z.string().optional(),
  tlsKey: z.string().optional(),
});

const inboundCreate = z.object({
  serverId: z.string().min(1),
  tag: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9_-]+$/, "仅允许字母数字下划线与连字符"),
  type: inboundType,
  listen: z.string().min(1).default("::"),
  listenPort: z.number().int().min(1).max(65535),
  enabled: z.boolean().default(true),
  config: z.union([vlessConfig, hysteria2Config]),
});

const inboundUpdate = inboundCreate.partial().omit({ serverId: true });

/** Fill in auto-generated Reality material when the form left it blank. */
async function fillVlessSecrets(config: {
  serverName: string;
  realityPrivateKey?: string;
  realityPublicKey?: string;
  shortIds?: string[];
}) {
  if (!config.realityPrivateKey) {
    const kp = await realityKeypair();
    config.realityPrivateKey = kp.privateKey;
    config.realityPublicKey = kp.publicKey;
  } else if (!config.realityPublicKey) {
    // sing-box cannot derive a pubkey from a supplied private key; keep the
    // stored pubkey so share links stay valid
  }
  if (!config.shortIds || config.shortIds.length === 0) {
    config.shortIds = [await randHex(8)];
  }
  return config;
}

/**
 * Hysteria2 needs a server certificate. When the form did not bring one,
 * generate a self-signed pair for the masquerade domain automatically.
 */
async function fillHysteria2Secrets(config: {
  masquerade: string;
  obfsPassword: string;
  tlsCert?: string;
  tlsKey?: string;
}) {
  if (!config.tlsCert || !config.tlsKey) {
    const { generateCertificates } = await import("../lib/tls");
    const host = config.masquerade.replace(/^https?:\/\//, "").split("/")[0] || "www.bing.com";
    const pair = await generateCertificates(host);
    config.tlsCert = pair.cert;
    config.tlsKey = pair.key;
  }
  return config;
}

export function inboundRoutes() {
  const routes = new Hono();

  routes.get("/", async (c) => {
    const serverId = c.req.query("serverId");
    const db = getDb();
    const rows = serverId
      ? db.select().from(inbounds).where(eq(inbounds.serverId, serverId)).orderBy(inbounds.createdAt).all()
      : db.select().from(inbounds).orderBy(inbounds.createdAt).all();
    return c.json(rows);
  });

  routes.post("/", zValidator("json", inboundCreate), async (c) => {
    const body = c.req.valid("json");
    const db = getDb();
    // HYPE-106: 'local' inbounds belong to the panel instance (no row).
    if (!isLocalInstanceId(body.serverId)) {
      const [server] = db.select().from(servers).where(eq(servers.id, body.serverId)).all();
      if (!server) return c.json({ error: "服务器不存在" }, 400);
    }

    // port/tag uniqueness within server
    const all = db.select().from(inbounds).where(eq(inbounds.serverId, body.serverId)).all();
    if (all.some((i) => i.listenPort === body.listenPort)) {
      return c.json({ error: `端口 ${body.listenPort} 已被其他入站占用` }, 409);
    }
    if (all.some((i) => i.tag === body.tag)) {
      return c.json({ error: `标签 ${body.tag} 已存在` }, 409);
    }

    let config = body.config as Record<string, unknown>;
    if (body.type === "vless") {
      config = await fillVlessSecrets(config as never);
    }
    if (body.type === "hysteria2") {
      config = await fillHysteria2Secrets(config as never);
    }

    const [row] = await db
      .insert(inbounds)
      .values({
        id: newId(),
        serverId: body.serverId,
        tag: body.tag,
        type: body.type,
        listen: body.listen ?? "::",
        listenPort: body.listenPort,
        enabled: body.enabled ?? true,
        config: body.config,
      })
      .returning();
    recordAudit({
      actor: actorFrom(c),
      action: "inbound.create",
      target: `inbound:${row.id}`,
      detail: `${row.tag} (${row.type}) :${row.listenPort} @ ${body.serverId}`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return c.json(row, 201);
  });

  routes.patch("/:id", zValidator("json", inboundUpdate), async (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const [existing] = db.select().from(inbounds).where(eq(inbounds.id, id)).all();
    if (!existing) return c.json({ error: "入站不存在" }, 404);
    const body = c.req.valid("json");

    if (body.listenPort && body.listenPort !== existing.listenPort) {
      const all = db.select().from(inbounds).where(eq(inbounds.serverId, existing.serverId)).all();
      if (all.some((i) => i.id !== id && i.listenPort === body.listenPort)) {
        return c.json({ error: `端口 ${body.listenPort} 已被其他入站占用` }, 409);
      }
    }

    const patch: {
      tag?: string;
      listen?: string;
      listenPort?: number;
      enabled?: boolean;
      config?: Record<string, unknown>;
      updatedAt: string;
    } = { updatedAt: new Date().toISOString() };
    if (body.tag !== undefined) patch.tag = body.tag;
    if (body.listen !== undefined) patch.listen = body.listen;
    if (body.listenPort !== undefined) patch.listenPort = body.listenPort;
    if (body.enabled !== undefined) patch.enabled = body.enabled;
    if (body.config !== undefined) {
      let cfg = body.config as {
        serverName: string;
        realityPrivateKey?: string;
        realityPublicKey?: string;
        shortIds?: string[];
      };
      if (existing.type === "vless") {
        // keep existing key material when the form resubmits it unchanged/empty
        const prev = (existing.config ?? {}) as {
          realityPrivateKey?: string;
          realityPublicKey?: string;
          shortIds?: string[];
        };
        if (!cfg.realityPrivateKey) {
          cfg.realityPrivateKey = prev.realityPrivateKey;
          if (!cfg.realityPublicKey) cfg.realityPublicKey = prev.realityPublicKey;
        }
        if ((!cfg.shortIds || cfg.shortIds.length === 0) && prev.shortIds) {
          cfg.shortIds = prev.shortIds;
        }
      }
      if (existing.type === "hysteria2") {
        // the TLS keypair is generated once at creation and never regressed
        const prev = (existing.config ?? {}) as { tlsCert?: string; tlsKey?: string };
        const patchCfg = cfg as { tlsCert?: string; tlsKey?: string };
        if (!patchCfg.tlsCert || !patchCfg.tlsKey) {
          patchCfg.tlsCert = prev.tlsCert;
          patchCfg.tlsKey = prev.tlsKey;
        }
      }
      patch.config = cfg;
    }

    const [row] = await db
      .update(inbounds)
      .set(patch)
      .where(eq(inbounds.id, id))
      .returning()
      .all();
    if (!row) return c.json({ error: "入站不存在" }, 404);
    recordAudit({
      actor: actorFrom(c),
      action: "inbound.update",
      target: `inbound:${id}`,
      detail: `${row.tag} (${row.type}) :${row.listenPort} ${row.enabled ? "启用" : "停用"}${body.config ? "（配置已更新）" : ""}`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return c.json(row);
  });

  routes.delete("/:id", async (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const [existing] = db.select().from(inbounds).where(eq(inbounds.id, id)).all();
    if (!existing) return c.json({ error: "入站不存在" }, 404);
    db.delete(inbounds).where(eq(inbounds.id, id)).run();
    recordAudit({
      actor: actorFrom(c),
      action: "inbound.delete",
      target: `inbound:${id}`,
      detail: `${existing.tag} (${existing.type}) :${existing.listenPort}`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return c.json({ ok: true });
  });

  return routes;
}

// re-export for tests
export const __schemas = { inboundCreate, inboundUpdate };
