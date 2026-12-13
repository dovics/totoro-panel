import { Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { createHash, randomBytes } from "node:crypto";
import { eq, lt } from "drizzle-orm";
import { getDb } from "../db";
import { panelUsers, sessions, settings } from "../db/schema";
import { recordAudit, type AuditActor } from "./audit";

export const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
export const COOKIE_NAME = "totoro_session";

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function hashPassword(password: string): string {
  return Bun.password.hashSync(password, { algorithm: "argon2id", memoryCost: 19456 });
}

function verifyPassword(password: string, hash: string): boolean {
  try {
    return Bun.password.verifySync(password, hash);
  } catch {
    return false;
  }
}

export function newId(): string {
  return crypto.randomUUID();
}

/** Cleans up expired sessions. Called opportunistically on login. */
function pruneSessions() {
  getDb()
    .delete(sessions)
    .where(lt(sessions.expiresAt, new Date().toISOString()))
    .run();
}

// --- first-boot setup ---------------------------------------------------------

export function adminCount(): number {
  return getDb().select({ id: panelUsers.id }).from(panelUsers).all().length;
}

/**
 * True until the first admin finishes guided setup. The bootstrap default
 * admin (created from TOTORO_ADMIN_PASSWORD or a generated password) counts
 * as NOT set up so the UI forces a real username/password on first run.
 */
export function needsSetup(): boolean {
  const flag = getDb().select().from(settings).where(eq(settings.key, "setup_done")).all()[0];
  if (flag?.value === "true") return false;
  return true;
}

/**
 * Bootstrap: create the first admin on an empty system. If
 * TOTORO_ADMIN_PASSWORD is set it is used; otherwise a random password is
 * generated and printed once to the server console (it is not stored in
 * plaintext anywhere).
 */
export function ensureBootstrapAdmin(): { username: string; password?: string } | null {
  if (adminCount() > 0) return null;
  const username = "admin";
  const envPassword = process.env.TOTORO_ADMIN_PASSWORD;
  const generated = randomBytes(9).toString("base64url");
  const password = envPassword ?? generated;
  getDb()
    .insert(panelUsers)
    .values({
      id: newId(),
      username,
      passwordHash: hashPassword(password),
    })
    .run();
  if (!envPassword) {
    console.log("┌──────────────────────────────────────────────────┐");
    console.log("│  首次启动：默认管理员已创建                        │");
    console.log(`│  用户名: ${username}                                    │`);
    console.log(`│  密码:   ${password}                            │`);
    console.log("│  （仅打印这一次，登录后请立即修改）                │");
    console.log("└──────────────────────────────────────────────────┘");
  } else {
    console.log("[bootstrap] admin account created from TOTORO_ADMIN_PASSWORD");
  }
  return { username, password: envPassword ? undefined : password };
}

// --- login rate limiting --------------------------------------------------------

const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 5;
const attempts = new Map<string, { count: number; resetAt: number }>();

function rateLimited(key: string): boolean {
  const now = Date.now();
  const rec = attempts.get(key);
  if (!rec || rec.resetAt < now) return false;
  return rec.count >= MAX_ATTEMPTS;
}

function recordFailure(key: string) {
  const now = Date.now();
  const rec = attempts.get(key);
  if (!rec || rec.resetAt < now) {
    attempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
  } else {
    rec.count += 1;
  }
  // opportunistic cleanup
  if (attempts.size > 1000) {
    for (const [k, v] of attempts) if (v.resetAt < now) attempts.delete(k);
  }
}

function clearFailures(key: string) {
  attempts.delete(key);
}

export function sessionRoutes() {
  const routes = new Hono();

  /** GET /status — setup + auth state for the SPA bootstrap (public). */
  routes.get("/status", (c) => {
    return c.json({
      needsSetup: needsSetup(),
      authenticated: false,
    });
  });

  routes.post("/login", async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const obj = (body ?? {}) as Record<string, unknown>;
    const username = typeof obj.username === "string" ? obj.username.trim() : "";
    const password = typeof obj.password === "string" ? obj.password : "";
    const ip =
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
      c.req.header("x-real-ip") ||
      "local";
    if (!username || !password) {
      return c.json({ error: "用户名和密码不能为空" }, 400);
    }

    const key = `${ip}:${username.toLowerCase()}`;
    if (rateLimited(key)) {
      recordAudit({
        actor: null,
        action: "auth.login.rate-limited",
        target: `auth:login:${username}`,
        detail: "too many failed attempts",
        ip,
      });
      return c.json({ error: "尝试次数过多，请 1 分钟后再试" }, 429);
    }

    const db = getDb();
    const [user] = db.select().from(panelUsers).where(eq(panelUsers.username, username)).all();
    const ok = user ? verifyPassword(password, user.passwordHash) : false;
    if (!user || !ok) {
      recordFailure(key);
      recordAudit({
        actor: null,
        action: "auth.login.failed",
        target: `auth:login:${username}`,
        detail: "invalid credentials",
        ip,
      });
      return c.json({ error: "用户名或密码错误" }, 401);
    }
    clearFailures(key);

    const token = randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
    pruneSessions();
    db.insert(sessions).values({
      token: hashToken(token),
      panelUserId: user.id,
      expiresAt,
      ip,
    } as never).run();
    setCookie(c, COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      maxAge: SESSION_TTL_MS / 1000,
    });
    recordAudit({
      actor: { id: user.id, username: user.username },
      action: "auth.login",
      target: "auth:login",
      detail: null,
      ip,
    });
    return c.json({ ok: true, username: user.username });
  });

  routes.post("/logout", (c) => {
    const token = getCookie(c, COOKIE_NAME);
    if (token) {
      getDb().delete(sessions).where(eq(sessions.token, hashToken(token))).run();
    }
    deleteCookie(c, COOKIE_NAME, { path: "/" });
    return c.json({ ok: true });
  });

  routes.get("/me", (c) => {
    const token = getCookie(c, COOKIE_NAME);
    if (!token) return c.json({ authenticated: false }, 401);
    const row = getDb()
      .select()
      .from(sessions)
      .where(eq(sessions.token, hashToken(token)))
      .all()[0];
    if (!row || row.expiresAt < new Date().toISOString()) {
      return c.json({ authenticated: false }, 401);
    }
    const [user] = getDb().select().from(panelUsers).where(eq(panelUsers.id, row.panelUserId)).all();
    return c.json({
      authenticated: true,
      username: user?.username ?? null,
      needsSetup: needsSetup(),
    });
  });

  /**
   * POST /setup — first-boot guided admin creation.
   * Only allowed while setup is incomplete; replaces the bootstrap admin.
   */
  routes.post("/setup", async (c) => {
    if (!needsSetup()) return c.json({ error: "初始化已完成" }, 409);
    const body: unknown = await c.req.json().catch(() => null);
    const obj = (body ?? {}) as Record<string, unknown>;
    const username = typeof obj.username === "string" ? obj.username.trim() : "";
    const password = typeof obj.password === "string" ? obj.password : "";
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
      return c.json({ error: "用户名需 3-32 位字母数字或 _.-" }, 400);
    }
    if (password.length < 8) {
      return c.json({ error: "密码至少 8 位" }, 400);
    }
    const db = getDb();
    // replace the bootstrap default admin, keep any extra admins
    db.delete(panelUsers).where(eq(panelUsers.username, "admin")).run();
    const [created] = db
      .insert(panelUsers)
      .values({ id: newId(), username, passwordHash: hashPassword(password) })
      .returning({ id: panelUsers.id })
      .all();
    db.insert(settings)
      .values({ key: "setup_done", value: "true", updatedAt: new Date().toISOString() })
      .onConflictDoUpdate({ target: settings.key, set: { value: "true", updatedAt: new Date().toISOString() } })
      .run();
    const ip =
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
      c.req.header("x-real-ip") ||
      "local";
    recordAudit({
      actor: { id: created.id, username },
      action: "auth.setup",
      target: "auth:setup",
      detail: `admin account created: ${username}`,
      ip,
    });
    // sign in immediately: hand back a session cookie so the SPA can enter
    // the panel without a second manual login (matches POST /login behavior)
    const token = randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
    pruneSessions();
    db.insert(sessions).values({
      token: hashToken(token),
      panelUserId: created.id,
      expiresAt,
      ip,
    } as never).run();
    setCookie(c, COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      maxAge: SESSION_TTL_MS / 1000,
    });
    return c.json({ ok: true, username });
  });

  /** POST /password — change own password (requires auth). */
  routes.post("/password", async (c) => {
    const token = getCookie(c, COOKIE_NAME);
    if (!token) return c.json({ error: "未登录" }, 401);
    const row = getDb()
      .select()
      .from(sessions)
      .where(eq(sessions.token, hashToken(token)))
      .all()[0];
    if (!row || row.expiresAt < new Date().toISOString()) {
      return c.json({ error: "会话已过期" }, 401);
    }
    const [user] = getDb().select().from(panelUsers).where(eq(panelUsers.id, row.panelUserId)).all();
    if (!user) return c.json({ error: "用户不存在" }, 404);
    const body: unknown = await c.req.json().catch(() => null);
    const obj = (body ?? {}) as Record<string, unknown>;
    const current = typeof obj.currentPassword === "string" ? obj.currentPassword : "";
    const next = typeof obj.newPassword === "string" ? obj.newPassword : "";
    if (!verifyPassword(current, user.passwordHash)) {
      return c.json({ error: "当前密码不正确" }, 403);
    }
    if (next.length < 8) return c.json({ error: "新密码至少 8 位" }, 400);
    getDb()
      .update(panelUsers)
      .set({ passwordHash: hashPassword(next) })
      .where(eq(panelUsers.id, user.id))
      .run();
    // invalidate all other sessions of this user
    getDb().delete(sessions).where(eq(sessions.panelUserId, user.id)).run();
    const newToken = randomBytes(32).toString("hex");
    getDb().insert(sessions).values({
      token: hashToken(newToken),
      panelUserId: user.id,
      expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
    } as never).run();
    setCookie(c, COOKIE_NAME, newToken, {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      maxAge: SESSION_TTL_MS / 1000,
    });
    recordAudit({
      actor: { id: user.id, username: user.username },
      action: "auth.password-change",
      target: `panel-user:${user.id}`,
      detail: null,
      ip: null,
    });
    return c.json({ ok: true });
  });

  return routes;
}

export type { AuditActor };
