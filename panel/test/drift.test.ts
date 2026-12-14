import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { app, bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { resetDb } from "./helpers";
import { servers, inbounds, users, userInbound, configState } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { encrypt } from "../src/lib/crypto";
import { newId } from "../src/lib/auth";
import { detectDrift, driftedServers } from "../src/lib/drift";
import { applyLocal } from "../src/singbox/apply";
import { stopAllLocal } from "../src/singbox/supervisor";

process.env.TOTORO_MASTER_KEY = "test-drift-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-drift";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";
process.env.TOTORO_CONFIG_DIR = "./.tmp-test-drift-configs";

const hasSingbox = !!process.env.TOTORO_SINGBOX_BIN;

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

function seedInbound(serverId: string, tag: string, port: number) {
  const id = newId();
  getDb().insert(inbounds).values({
    id,
    serverId,
    tag,
    type: "vless",
    listen: "::",
    listenPort: port,
    enabled: true,
    config: {
      serverName: "www.microsoft.com",
      realityPrivateKey: "COS7bOUibsBicSI-2CLtujWlleCerdMthZrCB9bPvkw",
      realityPublicKey: "wLnOGH1jsXus8ocqHy0vtVa7BY18Hj96_tPkGCY8kiI",
      shortIds: ["abcd1234"],
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }).run();
  return id;
}

beforeAll(async () => {
  resetDb();
  bootstrap();
  await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
});

afterAll(() => {
  try {
    stopAllLocal();
  } catch {
    /* nothing running */
  }
});

describe("credential drift detection", () => {
  test("a fresh credential change without an apply marks the server drifted", async () => {
    const db = getDb();
    db.insert(servers).values({
      id: "srv-drift",
      name: "drift-srv",
      type: "ssh",
      publicHost: "203.0.113.10",
      host: "drift-host",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }).run();
    const inbId = seedInbound("srv-drift", "vless-drift", 9201);
    const uid = newId();
    db.insert(users).values({ id: uid, username: "drift-user", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).run();
    db.insert(userInbound).values({
      id: newId(),
      userId: uid,
      inboundId: inbId,
      credential: encrypt(JSON.stringify({ uuid: "drift-uuid-1" })),
      createdAt: new Date("2026-12-14T10:00:00Z").toISOString(),
      updatedAt: new Date("2026-12-14T12:00:00Z").toISOString(),
    }).run();

    const drift = detectDrift().find((d) => d.serverId === "srv-drift");
    expect(drift?.drifted).toBe(true);
    expect(drift?.affectedTags).toEqual(["vless-drift"]);
    expect(drift?.lastCredentialChange).toBe(new Date("2026-12-14T12:00:00Z").toISOString());
    expect(drift?.lastAppliedAt ?? null).toBeNull();
    expect(driftedServers().map((d) => d.serverId)).toContain("srv-drift");
  });

  test("a successful apply after the change clears the drift", async () => {
    const db = getDb();
    if (!db.select().from(servers).where(eq(servers.id, "local")).all().length) {
      db.insert(servers).values({ id: "local", name: "本地 sing-box", type: "local", publicHost: "127.0.0.1" }).run();
    }
    const inbId = seedInbound("local", "vless-drift-local", 9202);
    const uid = newId();
    db.insert(users).values({ id: uid, username: "drift-local-user", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).run();
    db.insert(userInbound).values({
      id: newId(),
      userId: uid,
      inboundId: inbId,
      credential: encrypt(JSON.stringify({ uuid: "drift-uuid-2" })),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }).run();

    // drifted right after the credential change (never applied)
    expect(detectDrift().find((d) => d.serverId === "local")?.drifted).toBe(true);

    // a FAILED apply does NOT clear the drift (config_state.status='failed',
    // exactly what recordApply writes when sing-box check rejects a config)
    const failedAt = new Date().toISOString();
    const existing = db.select().from(configState).where(eq(configState.serverId, "local")).all();
    if (existing.length) {
      db.update(configState).set({ status: "failed", appliedAt: failedAt, configJson: "{}", lastError: "simulated" }).where(eq(configState.serverId, "local")).run();
    } else {
      db.insert(configState).values({ serverId: "local", status: "failed", appliedAt: failedAt, configJson: "{}", lastError: "simulated" }).run();
    }
    expect(detectDrift().find((d) => d.serverId === "local")?.drifted).toBe(true);

    if (hasSingbox) {
      // a real successful apply clears the drift
      const ok = await applyLocal("local", { kind: "apply", summary: "drift test (successful apply)" });
      expect(ok.ok).toBe(true);
    } else {
      // no binary: stamp config_state manually to simulate a successful apply
      const okNow = new Date().toISOString();
      db.update(configState).set({ status: "ok", appliedAt: okNow, lastError: null }).where(eq(configState.serverId, "local")).run();
    }
    expect(detectDrift().find((d) => d.serverId === "local")?.drifted).toBe(false);
  });

  test("GET /api/config-drift lists drifted servers (auth required)", async () => {
    const unauth = await app.request("http://localhost/api/config-drift");
    expect(unauth.status).toBe(401);
    const res = await api("GET", "/api/config-drift");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      servers: Array<{ serverId: string; drifted: boolean }>;
      drifted: Array<{ serverId: string }>;
    };
    expect(Array.isArray(body.servers)).toBe(true);
    expect(Array.isArray(body.drifted)).toBe(true);
    // the never-applied SSH server from the first test stays drifted
    expect(body.drifted.map((d) => d.serverId)).toContain("srv-drift");
    expect(body.servers.find((d) => d.serverId === "local")?.drifted).toBe(false);
  });
});
