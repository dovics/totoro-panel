import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { app, bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { inbounds, users, servers as serversTable } from "../src/db/schema";
import { resetDb } from "./helpers";

process.env.TOTORO_MASTER_KEY = "test-api-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-data";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";
// vless inbound creation shells out to `sing-box generate reality-keypair`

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

beforeAll(() => {
  resetDb();
  bootstrap();
  // login
});

describe("auth guard", () => {
  test("unauthenticated request is rejected", async () => {
    const res = await app.request("http://localhost/api/servers-config");
    expect(res.status).toBe(401);
  });

  test("login sets session cookie and grants access", async () => {
    const res = await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    expect(res.status).toBe(200);
    expect(cookie).toContain("totoro_session=");
    // HYPE-106: bootstrap no longer seeds a local servers row; the registry
    // only lists rows a test/operator created. Seed one to prove access.
    getDb().insert(serversTable).values({
      id: "srv-auth",
      name: "SSH 服务器",
      type: "ssh",
      host: "203.0.113.10",
      publicHost: "203.0.113.10",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }).run();
    const res2 = await api("GET", "/api/servers-config");
    expect(res2.status).toBe(200);
    const servers = await res2.json();
    expect(servers.length).toBeGreaterThan(0);
  });
});

describe("version reporting", () => {
  test("GET /api/version is public and returns a version string", async () => {
    const res = await app.request("http://localhost/api/version");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { version: string };
    expect(body.version).toBeTruthy();
    expect(typeof body.version).toBe("string");
  });

  test("GET /api/platform-info carries version alongside runtime info (authed)", async () => {
    const res = await api("GET", "/api/platform-info");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { version: string; node: string; uptimeSec: number };
    expect(body.version).toBeTruthy();
    expect(body.node).toContain("-");
    expect(typeof body.uptimeSec).toBe("number");
  });
});

describe("inbound & user CRUD", () => {
  test("create vless inbound, create user, list, delete", async () => {
    const created = await api("POST", "/api/inbounds", {
      serverId: "local",
      tag: "test-vless",
      type: "vless",
      listenPort: 18443,
      config: { serverName: "www.microsoft.com", shortIds: ["abcdef12"] },
    });
    expect(created.status).toBe(201);
    const inb = await created.json();

    const u = await api("POST", "/api/users", {
      username: "testuser",
      inboundIds: [inb.id],
    });
    expect(u.status).toBe(201);

    const list = await api("GET", "/api/users");
    const users = (await list.json()) as any[];
    const found = users.find((x) => x.username === "testuser");
    expect(found).toBeTruthy();
    expect(found.memberships.length).toBe(1);
    expect(found.memberships[0].shareLink).toContain("vless://");

    const dup = await api("POST", "/api/inbounds", {
      serverId: "local",
      tag: "test-vless2",
      type: "vless",
      listenPort: 18443,
      config: { serverName: "www.microsoft.com", shortIds: [] },
    });
    expect(dup.status).toBe(409);

    const del = await api("DELETE", `/api/users/${found.id}`);
    expect(del.status).toBe(200);
    const delInb = await api("DELETE", `/api/inbounds/${inb.id}`);
    expect(delInb.status).toBe(200);
  });
});

afterAll(() => {
  // nothing — tmp data dir is gitignored via data/ pattern? add cleanup
});
