import { describe, test, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { app, bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { servers, inbounds, users, userInbound, auditLogs } from "../src/db/schema";
import { resetDb } from "./helpers";

process.env.TOTORO_MASTER_KEY = "test-bootstrap-key";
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

const db = getDb();

beforeEach(() => {
  resetDb();
  cookie = "";
});

async function login() {
  const r = await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
  expect(r.status).toBe(200);
}

/** Register an SSH-type server pointing at a closed loopback port so any
 *  remote pipeline fails fast (ECONNREFUSED, no network dependency). */
async function createSshServer(name = "boot-server"): Promise<string> {
  const res = await api("POST", "/api/servers-config", {
    name,
    type: "ssh",
    host: "127.0.0.1",
    port: 1,
    username: "root",
    publicHost: "203.0.113.50",
  });
  expect(res.status).toBe(201);
  const row = (await res.json()) as { id: string };
  return row.id;
}

describe("bootstrap-state endpoint", () => {
  test("reports empty state for a fresh server and bootstrapped after seeding", async () => {
    bootstrap();
    await login();
    const id = await createSshServer();

    const empty = await api("GET", `/api/servers-config/${id}/bootstrap-state`);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({
      serverId: id,
      hasInbounds: false,
      hasUsers: false,
      bootstrapped: false,
      protocols: { vless: false, hysteria2: false },
    });

    // seed both protocols + a membership -> fully bootstrapped
    const [a] = await db
      .insert(inbounds)
      .values({
        id: "inb-a",
        serverId: id,
        tag: "vless-reality",
        type: "vless",
        listen: "::",
        listenPort: 443,
        config: { serverName: "www.microsoft.com", shortIds: ["x"] },
      })
      .returning();
    await db
      .insert(inbounds)
      .values({
        id: "inb-b",
        serverId: id,
        tag: "hysteria2",
        type: "hysteria2",
        listen: "::",
        listenPort: 36712,
        config: { masquerade: "https://www.bing.com", obfsPassword: "o" },
      })
      .returning();
    const [u] = await db.insert(users).values({ id: "usr-a", username: "admin" }).returning();
    await db.insert(userInbound).values({
      id: "link-a",
      userId: u.id,
      inboundId: a.id,
      credential: "x",
    });

    const full = await api("GET", `/api/servers-config/${id}/bootstrap-state`);
    const state = (await full.json()) as { bootstrapped: boolean; protocols: Record<string, boolean> };
    expect(full.status).toBe(200);
    expect(state.bootstrapped).toBe(true);
    expect(state.protocols).toEqual({ vless: true, hysteria2: true });
  });

  test("404 for unknown server; requires auth", async () => {
    bootstrap();
    cookie = "";
    const unauth = await app.request("http://localhost/api/servers-config/abc/bootstrap-state");
    expect(unauth.status).toBe(401);
    await login();
    const missing = await api("GET", "/api/servers-config/nope/bootstrap-state");
    expect(missing.status).toBe(404);
  });
});

describe("bootstrap endpoint idempotency", () => {
  test("creates defaults, deploy failure keeps them (422), replay is idempotent", async () => {
    bootstrap();
    await login();
    const id = await createSshServer();

    // First run: default protocols + auto deploy. The remote pipeline fails
    // fast against the closed loopback port — but inbounds/user are created
    // first and survive.
    const r1 = await api("POST", `/api/servers-config/${id}/bootstrap`, {});
    expect(r1.status).toBe(422);
    const b1 = (await r1.json()) as {
      ok: boolean;
      steps: { step: string; ok: boolean }[];
      inboundIds: string[];
      error?: string;
    };
    expect(b1.ok).toBe(false);
    expect(b1.error).toBeTruthy();
    const okSteps = b1.steps.filter((s) => s.ok).map((s) => s.step);
    expect(okSteps).toContain("inbound:vless");
    expect(okSteps).toContain("inbound:hysteria2");
    expect(okSteps).toContain("user");
    expect(b1.inboundIds.length).toBe(2);

    // objects persisted with auto-generated secret material
    const inbs = db.select().from(inbounds).where(eq(inbounds.serverId, id)).all();
    expect(inbs.map((i) => i.tag).sort()).toEqual(["hysteria2", "vless-reality"]);
    const vless = inbs.find((i) => i.type === "vless")!;
    const vcfg = vless.config as Record<string, unknown>;
    expect(typeof vcfg.realityPrivateKey).toBe("string");
    expect((vcfg.realityPrivateKey as string).length).toBeGreaterThan(20);
    expect(Array.isArray(vcfg.shortIds) && (vcfg.shortIds as string[]).length).toBe(1);
    const hy2 = inbs.find((i) => i.type === "hysteria2")!;
    const hcfg = hy2.config as Record<string, unknown>;
    expect(hcfg.tlsCert).toBeTruthy();
    expect(hcfg.tlsKey).toBeTruthy();

    // user + per-protocol credentials exist
    const [u] = db.select().from(users).where(eq(users.username, "admin")).all();
    expect(u).toBeTruthy();
    const links = db.select().from(userInbound).where(eq(userInbound.userId, u.id)).all();
    expect(links.length).toBe(2);

    // Second run, deploy skipped: pure DB path, fully idempotent.
    const r2 = await api("POST", `/api/servers-config/${id}/bootstrap`, { deployAfter: false });
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as {
      ok: boolean;
      alreadyBootstrapped: boolean;
      steps: { detail: string }[];
    };
    expect(b2.ok).toBe(true);
    expect(b2.alreadyBootstrapped).toBe(true);
    expect(b2.steps.map((s) => s.detail).join(" ")).toContain("已存在");

    // no duplicates were created
    expect(db.select().from(inbounds).where(eq(inbounds.serverId, id)).all().length).toBe(2);
    expect(db.select().from(users).where(eq(users.username, "admin")).all().length).toBe(1);
  }, 20_000);

  test("existing inbound on the default port blocks that default with a clear error", async () => {
    bootstrap();
    await login();
    const id = await createSshServer("boot-existing");
    await db
      .insert(inbounds)
      .values({
        id: "inb-manual",
        serverId: id,
        tag: "manual-node",
        type: "vless",
        listen: "::",
        listenPort: 443,
        config: { serverName: "example.com", realityPrivateKey: "k", shortIds: ["s"] },
      })
      .returning();

    const r = await api("POST", `/api/servers-config/${id}/bootstrap`, { deployAfter: false });
    expect(r.status).toBe(422);
    const b = (await r.json()) as { error?: string; steps: { step: string; ok: boolean }[] };
    expect(b.error).toContain("443");
    const tags = db.select().from(inbounds).where(eq(inbounds.serverId, id)).all().map((i) => i.tag);
    expect(tags).toContain("manual-node");
    expect(tags).not.toContain("vless-reality");
  });

  test("existing user and memberships are reused, credentials not overwritten", async () => {
    bootstrap();
    await login();
    const id = await createSshServer("boot-user-reuse");
    // both default protocols seeded, user pre-exists with one membership
    const [inb] = await db
      .insert(inbounds)
      .values({
        id: "inb-hy2",
        serverId: id,
        tag: "hysteria2",
        type: "hysteria2",
        listen: "::",
        listenPort: 36712,
        config: { masquerade: "https://www.bing.com", obfsPassword: "o", tlsCert: "c", tlsKey: "k" },
      })
      .returning();
    const [u] = await db.insert(users).values({ id: "u-own", username: "admin" }).returning();
    await db
      .insert(userInbound)
      .values({ id: "link-own", userId: u.id, inboundId: inb.id, credential: "preset" })
      .run();

    const r = await api("POST", `/api/servers-config/${id}/bootstrap`, {
      protocols: ["hysteria2"],
      deployAfter: false,
    });
    expect(r.status).toBe(200);
    const b = (await r.json()) as {
      ok: boolean;
      alreadyBootstrapped: boolean;
      userId: string | null;
      steps: { detail: string }[];
    };
    expect(b.ok).toBe(true);
    expect(b.alreadyBootstrapped).toBe(true);
    expect(b.userId).toBe("u-own");
    // the pre-existing credential was NOT overwritten
    const links = db.select().from(userInbound).where(eq(userInbound.userId, u.id)).all();
    expect(links.length).toBe(1);
    expect(links[0].credential).toBe("preset");
  });

  test("audit trail carries the bootstrap summary and every sub-step", async () => {
    bootstrap();
    await login();
    const id = await createSshServer("boot-audit");
    await api("POST", `/api/servers-config/${id}/bootstrap`, { deployAfter: false });
    const actions = db.select().from(auditLogs).all().map((a) => a.action);
    expect(actions).toContain("server.bootstrap");
    expect(actions).toContain("server.bootstrap.inboundvless");
    expect(actions).toContain("server.bootstrap.inboundhysteria2");
    expect(actions).toContain("server.bootstrap.user");
  });

  test("unknown server -> 404", async () => {
    bootstrap();
    await login();
    const missing = await api("POST", "/api/servers-config/nope/bootstrap", {});
    expect(missing.status).toBe(404);
  });
});

describe("bootstrap progress endpoint", () => {
  test("running=false + null progress before any run; audit-reconstructed after finish", async () => {
    bootstrap();
    await login();
    const id = await createSshServer("boot-progress");

    const empty = await api("GET", `/api/servers-config/${id}/bootstrap-progress`);
    expect(empty.status).toBe(200);
    const e = (await empty.json()) as { running: boolean; progress: unknown };
    expect(e.running).toBe(false);
    expect(e.progress).toBeNull();

    // a completed run (deploy skipped -> pure DB path) leaves a terminal
    // progress view retrievable afterwards
    await api("POST", `/api/servers-config/${id}/bootstrap`, { deployAfter: false });
    const done = await api("GET", `/api/servers-config/${id}/bootstrap-progress`);
    const d = (await done.json()) as {
      running: boolean;
      progress: { status: string; steps: { step: string; ok: boolean }[]; message: string | null };
    };
    expect(d.running).toBe(false);
    expect(d.progress).toBeTruthy();
    expect(d.progress.status).toBe("done");
    const stepNames = d.progress.steps.map((s) => s.step);
    expect(stepNames).toContain("inbound:vless");
    expect(stepNames).toContain("user");
    expect(d.progress.steps.every((s) => s.ok)).toBe(true);
  });

  test("404 for unknown server; requires auth", async () => {
    bootstrap();
    cookie = "";
    const unauth = await app.request("http://localhost/api/servers-config/abc/bootstrap-progress");
    expect(unauth.status).toBe(401);
    await login();
    const missing = await api("GET", "/api/servers-config/nope/bootstrap-progress");
    expect(missing.status).toBe(404);
  });

  test("failed run reports error status with the failure message", async () => {
    bootstrap();
    await login();
    const id = await createSshServer("boot-progress-fail");
    // remote pipeline fails fast against the closed loopback port
    const r = await api("POST", `/api/servers-config/${id}/bootstrap`, {});
    expect(r.status).toBe(422);
    const done = await api("GET", `/api/servers-config/${id}/bootstrap-progress`);
    const d = (await done.json()) as {
      running: boolean;
      progress: { status: string; message: string | null; steps: { ok: boolean }[] };
    };
    expect(d.running).toBe(false);
    expect(d.progress.status).toBe("error");
    expect(d.progress.message).toBeTruthy();
    // steps completed before the failure are still listed as ok
    expect(d.progress.steps.some((s) => s.ok)).toBe(true);
  }, 20_000);
});

describe("local-server bootstrap", () => {
  test("runs without SSH; second run reports alreadyBootstrapped", async () => {
    bootstrap();
    await login();
    const r = await api("POST", "/api/servers-config/local/bootstrap", {
      protocols: ["hysteria2"],
      hy2Port: 36720,
      adminUsername: "wizard-user",
      deployAfter: false,
    });
    expect(r.status).toBe(200);
    const b = (await r.json()) as {
      ok: boolean;
      inboundIds: string[];
      username: string | null;
      steps: { step: string; ok: boolean }[];
    };
    expect(b.ok).toBe(true);
    expect(b.inboundIds.length).toBe(1);
    expect(b.username).toBe("wizard-user");
    expect(b.steps.map((s) => s.step)).toContain("deploy");

    const r2 = await api("POST", "/api/servers-config/local/bootstrap", {
      protocols: ["hysteria2"],
      hy2Port: 36712,
      adminUsername: "wizard-user",
      deployAfter: false,
    });
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as { alreadyBootstrapped: boolean };
    expect(b2.alreadyBootstrapped).toBe(true);
  });
});
