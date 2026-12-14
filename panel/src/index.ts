import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { getDb } from "./db";
import { sessions, servers } from "./db/schema";
import {
  sessionRoutes,
  newId,
  ensureBootstrapAdmin,
  needsSetup,
  COOKIE_NAME,
  hashToken,
} from "./lib/auth";
import { actorFrom, recordAudit, listAudit } from "./lib/audit";
import { serverRoutes } from "./routes/servers";
import { inboundRoutes } from "./routes/inbounds";
import { userRoutes } from "./routes/users";
import { singboxRoutes } from "./routes/singbox";
import { remoteRoutes } from "./routes/remote-servers";
import { importRoutes } from "./routes/import";
import { revisionRoutes, auditQueryRoutes, backupRoutes } from "./routes/safety";
import { dbBackupRoutes } from "./routes/dbbackup";
import { startScheduledBackups } from "./lib/backups";
import { connectionRoutes } from "./routes/connections";
import { statsRoutes } from "./routes/stats";
import { logRoutes, serverLogRoutes } from "./routes/logs";
import { subRoutes, publicSubRoutes } from "./routes/subs";
import { subProfileRoutes } from "./routes/sub-profiles";
import { startQuotaEngine } from "./lib/quota-engine";
import { addLogClient, removeLogClient, logClientCount, replayLog, clearLogHub } from "./lib/loghub";
import { startLogCollectorSweep } from "./lib/logsupervisor";
import { pruneLogs } from "./lib/logstore";
import { startLocalPollerSweep } from "./lib/live";
import { fetchConnections } from "./lib/clash-client";
import { fanoutSnapshot } from "./lib/ws-hub";
import { localEgressRoutes } from "./routes/local-egress";
import { panelVersion } from "./lib/version";

export const app = new Hono<{
  Variables: { sessionToken: string };
}>();

// --- bootstrap: default admin + local server -------------------------------
export function bootstrap() {
  ensureBootstrapAdmin();
  const db = getDb();
  if (db.select().from(servers).all().length === 0) {
    db.insert(servers).values({
      id: "local",
      name: "本地 sing-box",
      type: "local",
      publicHost: "127.0.0.1",
    }).run();
    console.log("[bootstrap] default local server entry created");
  }
}
// --- auth guard for /api/* ---------------------------------------------------
const PUBLIC_API = new Set([
  "/api/auth/login",
  "/api/auth/me",
  "/api/auth/status",
  "/api/auth/setup",
  "/api/version",
]);

app.use("/api/*", async (c, next) => {
  if (PUBLIC_API.has(c.req.path)) return next();
  const token = getCookie(c, COOKIE_NAME);
  if (!token) return c.json({ error: "未登录" }, 401);
  const tokenHash = hashToken(token);
  const row = getDb()
    .select()
    .from(sessions)
    .where(eq(sessions.token, tokenHash))
    .all()[0];
  if (!row || row.expiresAt < new Date().toISOString()) {
    return c.json({ error: "会话已过期，请重新登录" }, 401);
  }
  c.set("sessionToken", token);
  await next();
});

// --- public subscription endpoint (stage 8, HYPE-89) ---------------------------
// Mounted BEFORE the /api/* auth guard: /sub/:token authenticates with the
// token itself (no panel session), and is rate limited + access-logged.
app.route("/", publicSubRoutes());

// --- API routes ---------------------------------------------------------------
app.route("/api/auth", sessionRoutes());
app.route("/api/servers-config", serverRoutes());
app.route("/api/inbounds", inboundRoutes());
app.route("/api/users", userRoutes());
app.route("/api", singboxRoutes());
app.route("/api", remoteRoutes());
app.route("/api", importRoutes());
app.route("/api", revisionRoutes());
app.route("/api", auditQueryRoutes());
app.route("/api", backupRoutes());
app.route("/api", dbBackupRoutes());
app.route("/api", connectionRoutes());
app.route("/api", statsRoutes());
app.route("/api", logRoutes());
app.route("/api", serverLogRoutes());
app.route("/api/subs", subRoutes());
app.route("/api/sub-profiles", subProfileRoutes());
app.route("/api", localEgressRoutes());

// quota enforcement sweep (stage 6): periodic + after each stats tick
startQuotaEngine();

// scheduled SQLite snapshot backups (stage 9)
startScheduledBackups();

// log collectors (stage 7): follow servers that come online, prune retention every 6h
startLogCollectorSweep();
setInterval(() => pruneLogs(), 6 * 60 * 60 * 1000).unref?.();

// live connections (HYPE-105): the actual startLocalLiveMonitoring() call
// happens in server.ts when the panel process boots; keeping it out of
// import time means tests that import the app don't spawn loopback pollers.
export function startLocalLiveMonitoring(): void {
  startLocalPollerSweep(1_000, fetchConnections, (id) => fanoutSnapshot(id));
}

// --- audit log (read-only) -----------------------------------------------------
// Detailed paginated/filtered query lives in routes/safety.ts (auditQueryRoutes);
// this bare list stays for compatibility.
app.get("/api/audit-legacy", (c) => {
  const limit = Number(c.req.query("limit") ?? 50);
  const offset = Number(c.req.query("offset") ?? 0);
  const action = c.req.query("action") ?? undefined;
  const rows = listAudit({ limit, offset, action });
  return c.json(rows);
});

// --- live monitoring (stage 5) -----------------------------------------------
//
// WS endpoint for the live connections stream. Handled at the Bun.serve
// level (before Hono sees the request) because Hono core has no Bun WS
// adapter; auth = same session cookie as the REST API.
export const WS_CONNECTIONS_PREFIX = "/api/ws/connections/";
export const WS_LOGS_PREFIX = "/api/ws/logs/";

export function handleWsUpgrade(req: Request, server: { upgrade(req: Request, opts?: unknown): boolean }): Response | undefined {
  const url = new URL(req.url);
  const logsMatch = url.pathname.startsWith(WS_LOGS_PREFIX);
  const connectionsMatch = url.pathname.startsWith(WS_CONNECTIONS_PREFIX);
  if (!logsMatch && !connectionsMatch) return undefined;
  const serverId = decodeURIComponent(
    url.pathname.slice((logsMatch ? WS_LOGS_PREFIX : WS_CONNECTIONS_PREFIX).length),
  );
  if (!serverId) return new Response("missing server id", { status: 400 });

  // same session check as the /api/* guard
  const cookieHeader = req.headers.get("cookie") ?? "";
  const m = new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;]+)`).exec(cookieHeader);
  const token = m?.[1];
  if (!token) return new Response("unauthorized", { status: 401 });
  const row = getDb()
    .select()
    .from(sessions)
    .where(eq(sessions.token, hashToken(token)))
    .all()[0];
  if (!row || row.expiresAt < new Date().toISOString()) {
    return new Response("unauthorized", { status: 401 });
  }

  const ok = server.upgrade(req, {
    data: { serverId, kind: logsMatch ? "logs" : "connections" },
  });
  if (!ok) return new Response("upgrade failed", { status: 400 });
  return undefined; // handled
}

// --- platform info for the dashboard shell -------------------------------------
app.get("/api/platform-info", (c) => {
  const info = {
    version: panelVersion(),
    node: `${process.platform}-${process.arch}`,
    bun: typeof Bun !== "undefined" ? Bun.version : null,
    uptimeSec: Math.round(process.uptime()),
  };
  return c.json(info);
});

// --- public version probe (no auth): lets users/deploy scripts confirm which
// build a running panel is on without leaking anything else -------------------
app.get("/api/version", (c) => {
  return c.json({ version: panelVersion() });
});

app.onError((err, c) => {
  console.error("[error]", err);
  return c.json({ error: err.message ?? "内部错误" }, 500);
});

// --- static frontend (built web/dist) -----------------------------------------
//
// Two serving modes:
//  1. Compiled binary (Docker prod): assets are inlined into panel/src/
//     web-dist.ts at build time and served from memory — zero filesystem
//     dependencies.
//  2. Source/bun-run mode: fall back to the on-disk web/dist directory.

function serveEmbedded(): boolean {
  try {
    // statically imported, but guard for the dev case where the generated
    // module is absent from old bundles
    const { EMBEDDED_WEB_DIST } = require("./web-dist");
    if (!EMBEDDED_WEB_DIST?.length) return false;
    const byPath = new Map<string, { mime: string; data: Uint8Array }>(
      EMBEDDED_WEB_DIST.map((f: { path: string; mime: string; data: Uint8Array }) => [f.path, f]),
    );
    app.get("*", (c) => {
      const urlPath = decodeURIComponent(new URL(c.req.url).pathname);
      const hit = byPath.get(urlPath) ?? byPath.get("/index.html"); // SPA fallback
      if (!hit) return c.text("frontend not embedded", 500);
      return new Response(new Uint8Array(hit.data), {
        headers: { "content-type": hit.mime },
      });
    });
    console.log(`[static] serving ${EMBEDDED_WEB_DIST.length} embedded frontend files`);
    return true;
  } catch {
    return false;
  }
}

if (!serveEmbedded()) {
  const distDir = path.resolve(process.env.TOTORO_WEB_DIST ?? path.join(process.cwd(), "../web/dist"));
  if (existsSync(distDir)) {
    console.log(`[static] serving frontend from ${distDir}`);
    const MIME = new Map([
      [".html", "text/html; charset=utf-8"],
      [".js", "text/javascript"],
      [".css", "text/css"],
      [".svg", "image/svg+xml"],
      [".png", "image/png"],
      [".ico", "image/x-icon"],
      [".json", "application/json"],
      [".woff2", "font/woff2"],
      [".map", "application/json"],
    ]);
    app.get("*", (c) => {
      const urlPath = decodeURIComponent(new URL(c.req.url).pathname);
      let file = path.join(distDir, urlPath === "/" ? "index.html" : urlPath);
      if (!existsSync(file) || !statSync(file).isFile()) {
        file = path.join(distDir, "index.html"); // SPA fallback
      }
      const f = Bun.file(file);
      return new Response(f, {
        headers: { "content-type": MIME.get(path.extname(file)) ?? "application/octet-stream" },
      });
    });
  }
}
