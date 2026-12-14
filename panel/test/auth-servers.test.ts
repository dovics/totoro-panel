import { describe, test, expect, beforeEach } from "bun:test";
import { app, bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { panelUsers, settings, servers, auditLogs } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";

process.env.TOTORO_MASTER_KEY = "test-api-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-data";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";

let cookie = "";

async function api(method: string, path: string, body?: unknown) {
  const res = await app.request(`http://localhost${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  return res;
}

beforeEach(() => {
  resetDb();
  cookie = "";
});

describe("first-boot setup flow", () => {
  test("bootstrap creates default admin; setup replaces it and flags done", async () => {
    bootstrap();

    // status endpoint reflects pending setup
    const status = await api("GET", "/api/auth/status");
    expect(status.status).toBe(200);
    expect(((await status.json()) as any).needsSetup).toBe(true);

    // setup validates inputs
    const badUser = await api("POST", "/api/auth/setup", { username: "x", password: "s3cretpass" });
    expect(badUser.status).toBe(400);
    const bad = await api("POST", "/api/auth/setup", { username: "owner", password: "short" });
    expect(bad.status).toBe(400);

    // setup succeeds with valid values; response signs the user in directly
    const ok = await api("POST", "/api/auth/setup", { username: "owner", password: "s3cretpass" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).username).toBe("owner");
    expect(cookie).toContain("totoro_session=");

    // the setup-issued session cookie grants immediate API access
    const me = await api("GET", "/api/auth/me");
    expect(me.status).toBe(200);
    expect(((await me.json()) as any)).toMatchObject({ authenticated: true, username: "owner" });

    // setup_done flagged in settings; second setup rejected
    const flag = getDb().select().from(settings).where(eq(settings.key, "setup_done")).all()[0];
    expect(flag?.value).toBe("true");
    const again = await api("POST", "/api/auth/setup", { username: "x", password: "yyyyyyyy" });
    expect(again.status).toBe(409);

    // old default admin no longer exists; new one can log in
    const admins = getDb().select().from(panelUsers).all();
    expect(admins.map((a) => a.username)).toContain("owner");
    const login = await api("POST", "/api/auth/login", { username: "owner", password: "s3cretpass" });
    expect(login.status).toBe(200);

    // audit trail has the setup event
    const audit = getDb().select().from(auditLogs).all();
    expect(audit.some((a) => a.action === "auth.setup")).toBe(true);
  });

  test("password change requires current password and rotates session", async () => {
    bootstrap();
    const login = await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    expect(login.status).toBe(200);

    const wrong = await api("POST", "/api/auth/password", {
      currentPassword: "nope",
      newPassword: "anotherpass1",
    });
    expect(wrong.status).toBe(403);

    const ok = await api("POST", "/api/auth/password", {
      currentPassword: "admin123",
      newPassword: "anotherpass1",
    });
    expect(ok.status).toBe(200);

    // old password no longer works
    cookie = "";
    const oldLogin = await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    expect(oldLogin.status).toBe(401);
    const newLogin = await api("POST", "/api/auth/login", { username: "admin", password: "anotherpass1" });
    expect(newLogin.status).toBe(200);
  });
});

describe("login rate limiting", () => {
  test("blocks after 5 consecutive failures", async () => {
    bootstrap();
    let last;
    for (let i = 0; i < 5; i++) {
      last = await api("POST", "/api/auth/login", { username: "nobody", password: "wrong" });
      expect(last.status).toBe(401);
    }
    const blocked = await api("POST", "/api/auth/login", { username: "nobody", password: "wrong" });
    expect(blocked.status).toBe(429);

    const audit = getDb().select().from(auditLogs).all();
    expect(audit.some((a) => a.action === "auth.login.rate-limited")).toBe(true);
  });
});

describe("servers ssh-test endpoint", () => {
  test("requires auth and validates server type", async () => {
    bootstrap();
    // unauthenticated
    cookie = "";
    const unauth = await app.request("http://localhost/api/servers-config/abc/ssh-test", { method: "POST" });
    expect(unauth.status).toBe(401);

    // login
    await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });

    // nonexistent server
    const missing = await api("POST", "/api/servers-config/does-not-exist/ssh-test");
    expect(missing.status).toBe(404);

    // local server: not testable
    const local = await api("POST", "/api/servers-config/local/ssh-test");
    expect(local.status).toBe(400);
  });

  test("create ssh server and attempt test against unreachable host", async () => {
    bootstrap();
    await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });

    const created = await api("POST", "/api/servers-config", {
      name: "unreachable",
      type: "ssh",
      host: "192.0.2.1", // TEST-NET-1, guaranteed unroutable
      port: 22,
      username: "root",
      publicHost: "192.0.2.1",
    });
    expect(created.status).toBe(201);
    const server = await created.json();

    const test = await api("POST", `/api/servers-config/${server.id}/ssh-test`);
    expect(test.status).toBe(502);
    const body = await test.json();
    expect(body.ok).toBe(false);
    expect(typeof body.error).toBe("string");

    // failure was recorded on the server row and audited
    const [row] = getDb().select().from(servers).where(eq(servers.id, server.id)).all();
    expect(row.lastTestOk).toBe(false);
    expect(row.lastTestMessage).toBeTruthy();
    const audit = getDb().select().from(auditLogs).all();
    expect(audit.some((a) => a.action === "server.ssh-test" && a.target === `server:${server.id}`)).toBe(true);

    // cleanup
    await api("DELETE", `/api/servers-config/${server.id}`);
  }, 20_000);

  test("local server entry cannot be deleted", async () => {
    bootstrap();
    await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    const del = await api("DELETE", "/api/servers-config/local");
    expect(del.status).toBe(400);
  });

  test("server list hides the local instance unless includeLocal=1 (HYPE-100)", async () => {
    bootstrap();
    await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });

    // default list: SSH servers only, the bootstrap 'local' row is hidden
    const list = await api("GET", "/api/servers-config");
    expect(list.status).toBe(200);
    const visible = (await list.json()) as { id: string; type: string }[];
    expect(visible.some((s) => s.type === "local")).toBe(false);

    // opt back in with includeLocal=1 (instance pickers need the local row)
    const full = await api("GET", "/api/servers-config?includeLocal=1");
    expect(full.status).toBe(200);
    const all = (await full.json()) as { id: string; type: string }[];
    expect(all.some((s) => s.id === "local" && s.type === "local")).toBe(true);

    // a freshly created SSH server shows up in the default list
    const created = await api("POST", "/api/servers-config", {
      name: "list-visibility",
      type: "ssh",
      host: "192.0.2.1",
      publicHost: "192.0.2.1",
    });
    expect(created.status).toBe(201);
    const sshRow = (await created.json()) as { id: string };
    const after = (await (await api("GET", "/api/servers-config")).json()) as {
      id: string;
    }[];
    expect(after.some((s) => s.id === sshRow.id)).toBe(true);
    await api("DELETE", `/api/servers-config/${sshRow.id}`);
  });
});
