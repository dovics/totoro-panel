import { Hono } from "hono";
import { createHash, randomBytes } from "node:crypto";
import { eq, inArray, desc, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { getDb } from "../db";
import { users, userInbound, inbounds, servers, subTokens, subAccessLogs, subProfiles } from "../db/schema";
import { newId } from "../lib/auth";
import { actorFrom, recordAudit } from "../lib/audit";
import { ipOf } from "./route-helpers";
import { decrypt, encrypt } from "../lib/crypto";
import { isExpired } from "../singbox/render";
import { quotaUsage } from "../lib/quota";
import { renderSubscription, subBaseOrigin, type SubPayload, type SubNodeInput } from "../sub/formats";
import { resolveProfile, type ResolvedProfile } from "../sub/profile";

/**
 * Subscription management + public subscription endpoint (stage 8, HYPE-89).
 *
 * Panel side (session-guarded, mounted under /api):
 *   GET    /api/subs                tokens for all users with their state + full URL
 *   POST   /api/subs                issue a token for a user
 *   POST   /api/subs/:id/rotate     rotate (revoke + reissue in one action)
 *   DELETE /api/subs/:id            revoke a token
 *   GET    /api/subs/access-logs    recent access trail
 *   GET    /api/subs/:id/qr         PNG QR code (mode=singbox import link | mode=url raw URL)
 *
 * Public endpoint (NO panel auth; the token IS the credential):
 *   GET /sub/:token?target=clash|singbox|v2ray
 *
 * Security: tokens are random 24-byte base64url strings with a fixed
 * prefix. The plaintext is persisted AES-256-GCM encrypted (token_enc)
 * next to its SHA-256 hash (lookup key), so the panel can re-display
 * the URL and QR code at any time. That is consistent with the threat
 * model: the payload the token unlocks contains the user's proxy
 * credentials, which are themselves stored decryptable (user_inbound
 * credential column). The public route is rate limited with a token
 * bucket (per IP + global cap). Every hit — valid or not — is recorded
 * in sub_access_logs.
 */

const SUB_PLAIN_PREFIX = "totoro_sub_";

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function newToken(): { plain: string; hash: string; tail: string } {
  const raw = randomBytes(24).toString("base64url");
  const plain = `${SUB_PLAIN_PREFIX}${raw}`;
  return { plain, hash: hashToken(plain), tail: raw.slice(-4) };
}

/**
 * Decrypt the stored token plaintext. Returns null for legacy rows that
 * only carry the SHA-256 hash (pre-token_enc); the UI offers a rotate
 * to convert them to re-viewable tokens.
 */
function storedPlain(row: { tokenEnc: string | null }): string | null {
  if (!row.tokenEnc) return null;
  try {
    return decrypt(row.tokenEnc);
  } catch {
    return null; // wrong/rotated TOTORO_MASTER_KEY — treat as unavailable
  }
}

/** Subscription URL for a plaintext token (panel-reachable base origin). */
export function subUrlFor(baseOrigin: string, token: string, target?: string): string {
  const t = target ? `?target=${target}` : "";
  return `${baseOrigin}/sub/${token}${t}`;
}

/**
 * Base origin for subscription links on this request: TOTORO_PUBLIC_URL
 * wins (protocol preserved); otherwise X-Forwarded-Proto decides http vs
 * https so a TLS-terminating reverse proxy yields https links (HYPE-114).
 *
 * Host preference: an explicit Host header (set by every real reverse
 * proxy and browser) wins; when absent (bun's app.request derives Host
 * from the URL without emitting a header) fall back to the URL's host.
 */
function subBaseFor(c: { req: { header(name: string): string | undefined; url: string } }): string {
  const host = c.req.header("host") ?? (new URL(c.req.url).host || undefined);
  return subBaseOrigin(host, c.req.header("x-forwarded-proto"));
}

/**
 * sing-box official apps (SFI/SFM/SFA/Hiddify…) only accept their own
 * import link when scanning a QR code: a bare subscription URL parses
 * into an import with an empty name and empty url, surfacing as blank
 * fields in the client's new-profile form. libbox's
 * ParseRemoteProfileImportLink reads url=<sub> from the query and the
 * profile name from the URL fragment, so we encode both here.
 */
export function singboxImportLinkFor(subUrl: string, name: string): string {
  const frag = name ? encodeURIComponent(name) : "sub";
  return `sing-box://import-remote-profile?url=${encodeURIComponent(subUrl)}#${frag}`;
}

/** What a QR code encodes: sing-box import link (default) or raw sub URL. */
export function qrPayloadFor(subUrl: string, mode: "singbox" | "url", username: string): string {
  return mode === "url" ? subUrl : singboxImportLinkFor(subUrl, username);
}

/** Collect the node list a subscription must expose for one user. */
export function buildPayload(
  user: Pick<typeof users.$inferSelect, "id" | "username" | "enabled" | "expiresAt" | "quotaBytes" | "quotaReset" | "createdAt" | "note" | "updatedAt">,
): SubPayload {
  const db = getDb();
  const usage = quotaUsage(user);
  const usable = user.enabled && !isExpired(user);

  const nodes: SubNodeInput[] = [];
  if (usable) {
    const links = db.select().from(userInbound).where(eq(userInbound.userId, user.id)).all();
    const linkByInbound = new Map(links.map((l) => [l.inboundId, l]));
    const inbs = links.length
      ? db.select().from(inbounds).where(inArray(inbounds.id, [...linkByInbound.keys()])).all()
      : [];
    const hostCache = new Map<string, string>();
    for (const inb of inbs) {
      if (!inb.enabled) continue;
      const link = linkByInbound.get(inb.id)!;
      let host = hostCache.get(inb.serverId);
      if (host === undefined) {
        const [srv] = db.select().from(servers).where(eq(servers.id, inb.serverId)).all();
        host = srv?.publicHost || "127.0.0.1";
        hostCache.set(inb.serverId, host);
      }
      let credential: { uuid?: string; password?: string } = {};
      try {
        credential = JSON.parse(decrypt(link.credential));
      } catch {
        continue; // broken credential row — skip rather than emit a dead node
      }
      nodes.push({ inbound: inb, credential, host, username: user.username });
    }
  }
  return {
    nodes,
    user: {
      username: user.username,
      usedBytes: usage.usedBytes,
      quotaBytes: user.quotaBytes,
      expiresAt: user.expiresAt,
    },
  };
}

/**
 * Resolve the route profile for one subscription render: token binding
 * first, then the panel default profile, finally the built-in template.
 */
export function profileForToken(token: { profileId: string | null }): ResolvedProfile {
  const db = getDb();
  if (token.profileId) {
    const [bound] = db.select().from(subProfiles).where(eq(subProfiles.id, token.profileId)).all();
    if (bound) return resolveProfile(bound);
    // bound profile was deleted — fall back to default (documented behavior)
  }
  const [def] = db.select().from(subProfiles).where(eq(subProfiles.isDefault, true)).all();
  if (def) return resolveProfile(def);
  return resolveProfile(null);
}

// ---------- rate limiting (token bucket) ---------------------------------------

type Bucket = { tokens: number; last: number };
const bucketsByIp = new Map<string, Bucket>();
let lastSweep = Date.now();

const RATE_CAPACITY = Number(process.env.TOTORO_SUB_RATE ?? 30); // burst
const RATE_REFILL_PER_SEC = RATE_CAPACITY / 60; // sustained: 30 req/min per IP
const GLOBAL_RATE_CAPACITY = 300;
const GLOBAL_REFILL_PER_SEC = 5;

function takeToken(key: string, capacity: number, refillPerSec: number): boolean {
  const now = Date.now();
  let b = bucketsByIp.get(key);
  if (!b) {
    b = { tokens: capacity, last: now };
    bucketsByIp.set(key, b);
  }
  b.tokens = Math.min(capacity, b.tokens + ((now - b.last) / 1000) * refillPerSec);
  b.last = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

function sweepBuckets() {
  const now = Date.now();
  if (now - lastSweep < 300_000) return;
  lastSweep = now;
  for (const [key, b] of bucketsByIp) {
    if (now - b.last > 3_600_000) bucketsByIp.delete(key);
  }
}

// ---------- panel-side routes ----------------------------------------------------

const subCreate = z.object({ userId: z.string().min(1), profileId: z.string().min(1).nullable().optional() });
const subUpdate = z.object({ profileId: z.string().min(1).nullable() });

export function subRoutes() {
  const routes = new Hono();

  // GET /api/subs — all tokens with their state and the current
  // subscription URL (plaintext is decryptable at rest, so it can always
  // be re-displayed; legacy hash-only rows return subUrl: null).
  routes.get("/", (c) => {
    const db = getDb();
    const rows = db
      .select({
        id: subTokens.id,
        userId: subTokens.userId,
        tokenTail: subTokens.tokenTail,
        tokenEnc: subTokens.tokenEnc,
        lastUserAgent: subTokens.lastUserAgent,
        lastAccessAt: subTokens.lastAccessAt,
        accessCount: subTokens.accessCount,
        profileId: subTokens.profileId,
        createdAt: subTokens.createdAt,
        username: users.username,
        userEnabled: users.enabled,
        userExpiresAt: users.expiresAt,
      })
      .from(subTokens)
      .leftJoin(users, eq(subTokens.userId, users.id))
      .all();
    const baseOrigin = subBaseFor(c);
    const userInbounds = db.select().from(userInbound).all();
    const inbRows = db.select().from(inbounds).all();
    const serverRows = db.select().from(servers).all();
    const loopbackServerIds = new Set(
      serverRows
        .filter((s) => ["127.0.0.1", "::1", "localhost"].includes((s.publicHost || "").trim().toLowerCase()))
        .map((s) => s.id),
    );
    const loopbackInboundIds = new Set(
      inbRows.filter((i) => loopbackServerIds.has(i.serverId)).map((i) => i.id),
    );
    const loopbackUserIds = new Set(
      userInbounds.filter((l) => loopbackInboundIds.has(l.inboundId)).map((l) => l.userId),
    );
    return c.json({
      baseOrigin,
      tokens: rows.map((r) => {
        const plain = storedPlain(r);
        const { tokenEnc: _enc, ...rest } = r;
        return {
          ...rest,
          subUrl: plain ? subUrlFor(baseOrigin, plain) : null,
          userExpired: !!r.userExpiresAt && r.userExpiresAt <= new Date().toISOString(),
          hasLoopbackNodes: loopbackUserIds.has(r.userId),
        };
      }),
    });
  });

  // POST /api/subs — issue a token; returns the plaintext URL exactly once
  routes.post("/", zValidator("json", subCreate), (c) => {
    const db = getDb();
    const body = c.req.valid("json");
    const [user] = db.select().from(users).where(eq(users.id, body.userId)).all();
    if (!user) return c.json({ error: "用户不存在" }, 404);
    const existing = db.select().from(subTokens).where(eq(subTokens.userId, user.id)).all();
    if (existing.length) {
      return c.json({ error: "该用户已有订阅 token，请使用重置功能" }, 409);
    }
    const t = newToken();
    const inserted = db
      .insert(subTokens)
      .values({ id: newId(), userId: user.id, tokenHash: t.hash, tokenEnc: encrypt(t.plain), tokenTail: t.tail, profileId: body.profileId ?? null })
      .returning()
      .all();
    const row = inserted[0];
    recordAudit({
      actor: actorFrom(c),
      action: "sub.token.create",
      target: `user:${user.id}`,
      detail: `订阅 token 已签发（尾号 ${t.tail}）`,
      ip: ipOf(c),
    });
    const baseOrigin = subBaseFor(c);
    return c.json({ token: row, subUrl: subUrlFor(baseOrigin, t.plain) }, 201);
  });

  // POST /api/subs/:id/rotate — revoke + reissue; returns the new plaintext URL
  routes.post("/:id/rotate", (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const [row] = db.select().from(subTokens).where(eq(subTokens.id, id)).all();
    if (!row) return c.json({ error: "token 不存在" }, 404);
    const t = newToken();
    const updated = db
      .update(subTokens)
      .set({
        tokenHash: t.hash,
        tokenEnc: encrypt(t.plain),
        tokenTail: t.tail,
        lastUserAgent: null,
        lastAccessAt: null,
        accessCount: 0,
      })
      .where(eq(subTokens.id, id))
      .returning()
      .all();
    recordAudit({
      actor: actorFrom(c),
      action: "sub.token.rotate",
      target: `user:${row.userId}`,
      detail: `订阅 token 已重置（新尾号 ${t.tail}，旧 token 立即失效）`,
      ip: ipOf(c),
    });
    const baseOrigin = subBaseFor(c);
    return c.json({ token: updated, subUrl: subUrlFor(baseOrigin, t.plain) });
  });

  // PATCH /api/subs/:id — bind or unbind a route profile
  routes.patch("/:id", zValidator("json", subUpdate), (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const body = c.req.valid("json");
    const [row] = db.select().from(subTokens).where(eq(subTokens.id, id)).all();
    if (!row) return c.json({ error: "token 不存在" }, 404);
    if (body.profileId) {
      const [profile] = db.select().from(subProfiles).where(eq(subProfiles.id, body.profileId)).all();
      if (!profile) return c.json({ error: "分流档案不存在" }, 404);
    }
    db.update(subTokens).set({ profileId: body.profileId }).where(eq(subTokens.id, id)).run();
    recordAudit({
      actor: actorFrom(c),
      action: "sub.token.profile.set",
      target: `sub-token:${id}`,
      detail: body.profileId ? `订阅已绑定分流档案 ${body.profileId}` : "订阅已解除分流档案绑定（回退默认）",
      ip: ipOf(c),
    });
    return c.json({ ok: true, profileId: body.profileId });
  });

  // DELETE /api/subs/:id — revoke
  routes.delete("/:id", (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const [row] = db.select().from(subTokens).where(eq(subTokens.id, id)).all();
    if (!row) return c.json({ error: "token 不存在" }, 404);
    db.delete(subTokens).where(eq(subTokens.id, id)).run();
    recordAudit({
      actor: actorFrom(c),
      action: "sub.token.delete",
      target: `user:${row.userId}`,
      detail: "订阅 token 已吊销",
      ip: ipOf(c),
    });
    return c.json({ ok: true });
  });

  // GET /api/subs/access-logs — recent access trail
  routes.get("/access-logs", (c) => {
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 100), 1), 500);
    const rows = getDb()
      .select({
        id: subAccessLogs.id,
        tokenId: subAccessLogs.tokenId,
        outcome: subAccessLogs.outcome,
        format: subAccessLogs.format,
        ip: subAccessLogs.ip,
        userAgent: subAccessLogs.userAgent,
        createdAt: subAccessLogs.createdAt,
        tokenTail: subTokens.tokenTail,
        username: users.username,
      })
      .from(subAccessLogs)
      .leftJoin(subTokens, eq(subAccessLogs.tokenId, subTokens.id))
      .leftJoin(users, eq(subTokens.userId, users.id))
      .orderBy(desc(subAccessLogs.id))
      .limit(limit)
      .all();
    return c.json({ items: rows });
  });

  // GET /api/subs/:id/qr — PNG QR code of the subscription URL.
  // mode=singbox (default) encodes a sing-box://import-remote-profile link
  // named after the user — what SFI/SFM/SFA expect when scanning. mode=url
  // encodes the raw subscription URL for generic clients (Shadowrocket,
  // Stash, Clash Meta, v2rayNG…).
  routes.get("/:id/qr", async (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const mode = c.req.query("mode") === "url" ? "url" : "singbox";
    const [row] = db.select().from(subTokens).where(eq(subTokens.id, id)).all();
    if (!row) return c.json({ error: "token 不存在" }, 404);
    const secret = storedPlain(row);
    if (!secret) {
      return c.json(
        { error: "该 token 创建于旧版本（未存明文）；重置一次即可恢复二维码" },
        409,
      );
    }
    const baseOrigin = subBaseFor(c);
    const subUrl = subUrlFor(baseOrigin, secret);
    const [user] = db.select().from(users).where(eq(users.id, row.userId)).all();
    const url = qrPayloadFor(subUrl, mode, user?.username ?? "sub");
    const QRCode = (await import("qrcode")).default;
    const png = await QRCode.toBuffer(url, {
      type: "png",
      width: 320,
      margin: 1,
      errorCorrectionLevel: "M",
    });
    return new Response(new Uint8Array(png), {
      headers: { "content-type": "image/png", "cache-control": "no-store" },
    });
  });

  return routes;
}

// ---------- public endpoint ------------------------------------------------------

const ACCESS_LOG_MAX = 5000;

function recordAccess(entry: {
  tokenId: string | null;
  outcome: "ok" | "invalid" | "disabled";
  format: string;
  ip: string | null;
  userAgent: string | null;
}) {
  const db = getDb();
  db.insert(subAccessLogs)
    .values({
      tokenId: entry.tokenId,
      outcome: entry.outcome,
      format: entry.format.slice(0, 20),
      ip: entry.ip,
      userAgent: entry.userAgent?.slice(0, 200) ?? null,
    })
    .run();
  // cheap retention: keep the newest ACCESS_LOG_MAX rows
  const count = db.select({ n: sql<number>`count(*)` }).from(subAccessLogs).get();
  if (Number(count?.n ?? 0) > ACCESS_LOG_MAX) {
    const cutoff = db
      .select({ id: subAccessLogs.id })
      .from(subAccessLogs)
      .orderBy(desc(subAccessLogs.id))
      .limit(1)
      .offset(ACCESS_LOG_MAX)
      .all()[0];
    if (cutoff) db.delete(subAccessLogs).where(lte(subAccessLogs.id, cutoff.id)).run();
  }
}

export function publicSubRoutes() {
  const routes = new Hono();

  routes.get("/sub/:token", (c) => {
    const db = getDb();
    const ip = ipOf(c);
    const ua = c.req.header("user-agent") ?? null;
    const token = c.req.param("token");

    // Malformed / wrong-prefix tokens are rejected before any expensive
    // work; the lookup below only ever hashes prefixed values.
    if (!token.startsWith(SUB_PLAIN_PREFIX) || token.length < SUB_PLAIN_PREFIX.length + 8) {
      recordAccess({ tokenId: null, outcome: "invalid", format: "?", ip, userAgent: ua });
      return c.text("invalid subscription token", 404);
    }
    if (
      !takeToken(`ip:${ip ?? "?"}`, RATE_CAPACITY, RATE_REFILL_PER_SEC) ||
      !takeToken("global", GLOBAL_RATE_CAPACITY, GLOBAL_REFILL_PER_SEC)
    ) {
      return c.text("rate limited, retry later", 429);
    }
    sweepBuckets();

    // explicit ?target=/​?format= wins; otherwise sniff the User-Agent so one
    // link (and one QR code) serves every client: sing-box apps (SFI/SFA/SFM,
    // Hiddify, Karing…) get JSON, v2ray-family apps get base64 share URIs,
    // everything else (Clash Meta / Stash / Shadowrocket / browsers) gets
    // Clash Meta YAML as before.
    const explicit = c.req.query("target") ?? c.req.query("format") ?? null;
    const formatRaw = explicit ?? (ua ? sniffFormat(ua) : "clash");
    const [row] = db.select().from(subTokens).where(eq(subTokens.tokenHash, hashToken(token))).all();
    if (!row) {
      recordAccess({ tokenId: null, outcome: "invalid", format: formatRaw, ip, userAgent: ua });
      return c.text("invalid subscription token", 404);
    }
    const [user] = db.select().from(users).where(eq(users.id, row.userId)).all();
    if (!user) {
      recordAccess({ tokenId: row.id, outcome: "invalid", format: formatRaw, ip, userAgent: ua });
      return c.text("invalid subscription token", 404);
    }

    const payload = buildPayload(user);
    const outcome: "ok" | "disabled" = payload.nodes.length ? "ok" : "disabled";
    const profile = profileForToken(row);
    const { body, contentType } = renderSubscription(payload, parseFormat(formatRaw), { profile });

    db.update(subTokens)
      .set({
        lastUserAgent: ua?.slice(0, 200) ?? null,
        lastAccessAt: new Date().toISOString(),
        accessCount: row.accessCount + 1,
      })
      .where(eq(subTokens.id, row.id))
      .run();
    recordAccess({ tokenId: row.id, outcome, format: formatRaw, ip, userAgent: ua });

    return c.body(body, 200, {
      "content-type": contentType,
      "subscription-userinfo": subUserInfoHeader(payload.user),
      "profile-update-interval": "12",
      "cache-control": "no-store",
    });
  });

  return routes;
}

function parseFormat(raw: string): "clash" | "singbox" | "v2ray" {
  const v = raw.toLowerCase();
  if (v === "singbox" || v === "sing-box") return "singbox";
  if (v === "v2ray" || v === "base64") return "v2ray";
  return "clash";
}

/**
 * Guess the subscription format from a client User-Agent (lower-cased
 * before matching). Order matters: check sing-box and v2ray families
 * first, then fall back to Clash Meta / Shadowrocket / anything else.
 * Never throws — unknown UAs simply get "clash".
 */
export function sniffFormat(userAgent: string): "clash" | "singbox" | "v2ray" {
  const ua = userAgent.toLowerCase();
  if (ua.includes("sing-box") || ua.includes("sfi") || ua.includes("sfa") || ua.includes("sfm") || ua.includes("sft") || ua.includes("karing") || ua.includes("hiddify")) {
    return "singbox";
  }
  if (ua.includes("v2rayng") || ua.includes("v2rayn") || ua.includes("shadowrocket") || ua.includes("streisand") || ua.includes("karing-client") || ua.includes("hap")) {
    return "v2ray";
  }
  return "clash";
}

/** Clash-style subscription userinfo header (upload/download/total/expire). */
export function subUserInfoHeader(user: {
  usedBytes: number;
  quotaBytes: number;
  expiresAt: string | null;
}): string {
  const upload = Math.max(0, Math.floor(user.usedBytes / 2));
  const download = Math.max(0, user.usedBytes - upload);
  return `upload=${upload}&download=${download}&total=${user.quotaBytes}&expire=${
    user.expiresAt ? Math.floor(new Date(user.expiresAt).getTime() / 1000) : 0
  }`;
}
