import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { app, bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { resetDb } from "./helpers";
import {
  servers,
  inbounds,
  users,
  userInbound,
  configState,
  configRevisions,
  auditLogs,
  settings,
} from "../src/db/schema";
import { eq } from "drizzle-orm";
import { encrypt } from "../src/lib/crypto";
import { newId } from "../src/lib/auth";
import { serversForUser, serversForInbounds } from "../src/lib/credential-resync";
import { stopAllLocal } from "../src/singbox/supervisor";

process.env.TOTORO_MASTER_KEY = "test-resync-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-resync";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";
process.env.TOTORO_CONFIG_DIR = "./.tmp-test-resync-configs";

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

/** Seed a vless inbound with valid Reality material on a server row. */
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

beforeAll(() => {
  resetDb();
  bootstrap();
});

afterAll(() => {
  try {
    stopAllLocal();
  } catch {
    /* nothing running */
  }
});

describe("credential resync helpers", () => {
  test("serversForUser / serversForInbounds resolve the hosting servers", () => {
    const db = getDb();
    db.insert(servers).values([
      { id: "srv-a", name: "A", type: "local", publicHost: "127.0.0.1", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      { id: "srv-b", name: "B", type: "ssh", publicHost: "203.0.113.2", host: "b-host", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    ]).run();
    const inbA = seedInbound("srv-a", "vless-a", 9001);
    const inbB = seedInbound("srv-b", "vless-b", 9002);
    const uid = newId();
    db.insert(users).values({ id: uid, username: "resync-user", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).run();
    db.insert(userInbound).values([
      { id: newId(), userId: uid, inboundId: inbA, credential: encrypt(JSON.stringify({ uuid: "u-a" })), createdAt: new Date().toISOString() },
      { id: newId(), userId: uid, inboundId: inbB, credential: encrypt(JSON.stringify({ uuid: "u-b" })), createdAt: new Date().toISOString() },
    ]).run();

    expect(serversForUser(uid).sort()).toEqual(["srv-a", "srv-b"]);
    expect(serversForInbounds([inbA, inbB]).sort()).toEqual(["srv-a", "srv-b"]);
    expect(serversForInbounds([])).toEqual([]);
    // both helpers dedupe inbounds hosted on the same server
    const inbA2 = seedInbound("srv-a", "vless-a2", 9003);
    expect(serversForInbounds([inbA, inbA2])).toEqual(["srv-a"]);
  });

  test("serversForUser includes the local instance when the user's credential drives the egress chain", () => {
    const db = getDb();
    // enable egress chained to srv-b's inbound; its only member is resync-user
    db.insert(settings).values({
      key: "local_egress",
      value: JSON.stringify({
        enabled: true,
        listenHost: "127.0.0.1",
        port: 2089,
        auth: { username: "", password: "" },
        chainServerId: "srv-b",
        chainInboundId: db.select().from(inbounds).all().find((i) => i.serverId === "srv-b")!.id,
        fallback: "direct",
      }),
      updatedAt: new Date().toISOString(),
    }).onConflictDoUpdate({ target: settings.key, set: { value: JSON.stringify({
      enabled: true,
      listenHost: "127.0.0.1",
      port: 2089,
      auth: { username: "", password: "" },
      chainServerId: "srv-b",
      chainInboundId: db.select().from(inbounds).all().find((i) => i.serverId === "srv-b")!.id,
      fallback: "direct",
    }), updatedAt: new Date().toISOString() } }).run();

    const chainUser = db.select().from(users).all().find((u) => u.username === "resync-user")!;
    const ids = serversForUser(chainUser.id);
    expect(ids).toContain("local");
    expect(ids).toContain("srv-b");
    // a different user is NOT affected by the egress chain
    const other = newId();
    db.insert(users).values({ id: other, username: "not-chain-user", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).run();
    expect(serversForUser(other)).not.toContain("local");

    // cleanup: disable egress again
    db.update(settings).set({ value: JSON.stringify({
      enabled: false,
      listenHost: "127.0.0.1",
      port: 2080,
      auth: { username: "", password: "" },
      chainServerId: null,
      chainInboundId: null,
      fallback: "direct",
    }) }).where(eq(settings.key, "local_egress")).run();
  });
});

describe("rotate endpoint triggers server resync", () => {
  test("rotate re-applies the local server config and reports the result", async () => {
    // local server + inbound + user with one membership
    const db = getDb();
    if (!db.select().from(servers).where(eq(servers.id, "local")).all().length) {
      db.insert(servers).values({ id: "local", name: "本地 sing-box", type: "local", publicHost: "127.0.0.1" }).run();
    }
    const inbId = seedInbound("local", "vless-rotate", 9101);
    const login = await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    expect(login.status).toBe(200);

    const created = (await (await api("POST", "/api/users", {
      username: "rotate-user",
      inboundIds: [inbId],
    }).then((r) => r.json())) as { id: string });

    const before = db.select().from(configState).where(eq(configState.serverId, "local")).all()[0];
    const credRow = db.select().from(userInbound).all().find((l) => l.userId === created.id)!;
    const oldCred = credRow.credential;

    const res = await api("POST", `/api/users/${created.id}/rotate/${inbId}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      resync: { ok: boolean; serverIds: string[]; errors: string[] };
    };
    expect(body.ok).toBe(true);
    // resync reported success for the hosting server
    expect(body.resync.ok).toBe(true);
    expect(body.resync.serverIds).toContain("local");
    expect(body.resync.errors).toEqual([]);

    // the applied config now carries the NEW credential
    const after = db.select().from(configState).where(eq(configState.serverId, "local")).all()[0];
    expect(after.status).toBe("ok");
    expect(after.appliedAt).not.toBe(before?.appliedAt ?? null);
    const cfg = JSON.parse(after.configJson!);
    const vless = cfg.inbounds.find((i: { tag: string }) => i.tag === "vless-rotate");
    const newCred = db.select().from(userInbound).all().find((l) => l.id === credRow.id)!.credential;
    expect(newCred).not.toBe(oldCred);
    const expectedUuid = JSON.parse(require("../src/lib/crypto").decrypt(newCred)).uuid;
    expect(vless.users.map((u: { uuid: string }) => u.uuid)).toContain(expectedUuid);

    // a config revision was snapshotted with the credential-resync summary
    const revs = db.select().from(configRevisions).where(eq(configRevisions.serverId, "local")).all();
    expect(revs.some((r) => r.summary.includes("凭证变更联动重下发"))).toBe(true);

    // audit trail: both the rotate and the resync are recorded
    const audits = db.select().from(auditLogs).all().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    expect(audits.some((a) => a.action === "user.rotate-credential")).toBe(true);
    expect(audits.some((a) => a.action === "config.credential-resync")).toBe(true);
  });

  test("rotate still succeeds when the resync fails, and reports the failure", async () => {
    // server row of type ssh with no reachable host: remoteDeploy fails
    const db = getDb();
    db.insert(servers).values({
      id: "srv-unreachable",
      name: "unreachable",
      type: "ssh",
      publicHost: "203.0.113.9",
      host: "unreachable-host.invalid",
      port: 22,
      username: "root",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }).run();
    const inbId = seedInbound("srv-unreachable", "vless-unreach", 9102);

    const created = (await (await api("POST", "/api/users", {
      username: "rotate-unreach",
      inboundIds: [inbId],
    }).then((r) => r.json())) as { id: string });

    const res = await api("POST", `/api/users/${created.id}/rotate/${inbId}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      resync: { ok: boolean; serverIds: string[]; errors: string[] };
    };
    // the credential WAS rotated in the DB...
    expect(body.ok).toBe(true);
    // ...but the resync honestly reports the deploy failure instead of hiding it
    expect(body.resync.ok).toBe(false);
    expect(body.resync.errors.length).toBeGreaterThan(0);
    expect(body.resync.serverIds).toContain("srv-unreachable");

    // audit trail records the failed resync distinctly
    const audits = db.select().from(auditLogs).all();
    expect(audits.some((a) => a.action === "config.credential-resync-failed")).toBe(true);
  });
});

describe("user enable toggle triggers resync", () => {
  test("disabling a user re-applies and removes them from the running config", async () => {
    const db = getDb();
    const inbId = seedInbound("local", "vless-toggle", 9103);
    const created = (await (await api("POST", "/api/users", {
      username: "toggle-user",
      inboundIds: [inbId],
    }).then((r) => r.json())) as { id: string });

    // make sure the enabled config is applied first
    await api("POST", "/api/servers/local/apply");

    const res = await api("PATCH", `/api/users/${created.id}`, { enabled: false });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      enabled: boolean;
      resync?: { ok: boolean; serverIds: string[]; errors: string[] };
    };
    expect(body.enabled).toBe(false);
    expect(body.resync?.ok).toBe(true);
    expect(body.resync?.serverIds).toContain("local");

    const state = db.select().from(configState).where(eq(configState.serverId, "local")).all()[0];
    const cfg = JSON.parse(state.configJson!);
    const vless = cfg.inbounds.find((i: { tag: string }) => i.tag === "vless-toggle");
    // disabled users disappear from the rendered server config entirely
    expect(vless.users).toHaveLength(0);
  });

  test("PATCH without an enabled change does not trigger a resync", async () => {
    const db = getDb();
    const created = (await (await api("POST", "/api/users", {
      username: "noenable-user",
      inboundIds: [],
    }).then((r) => r.json())) as { id: string });

    const res = await api("PATCH", `/api/users/${created.id}`, { note: "just a note" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { resync?: unknown };
    expect(body.resync).toBeUndefined();
  });
});

describe("membership rebind triggers resync for newly added inbounds", () => {
  test("PUT /:id/inbounds with a new inbound syncs its hosting server", async () => {
    const inbId = seedInbound("local", "vless-rebind", 9104);
    const created = (await (await api("POST", "/api/users", {
      username: "rebind-user",
      inboundIds: [],
    }).then((r) => r.json())) as { id: string });

    const res = await api("PUT", `/api/users/${created.id}/inbounds`, { inboundIds: [inbId] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      resync?: { ok: boolean; serverIds: string[]; errors: string[] };
    };
    expect(body.ok).toBe(true);
    expect(body.resync?.ok).toBe(true);
    expect(body.resync?.serverIds).toContain("local");

    // the new credential is live in the applied config
    const state = getDb().select().from(configState).where(eq(configState.serverId, "local")).all()[0];
    const cfg = JSON.parse(state.configJson!);
    const vless = cfg.inbounds.find((i: { tag: string }) => i.tag === "vless-rebind");
    expect(vless.users).toHaveLength(1);
  });

  test("PUT without additions triggers no resync", async () => {
    const db = getDb();
    const existing = db.select().from(users).all().find((u) => u.username === "rebind-user")!;
    const links = db.select().from(userInbound).all().filter((l) => l.userId === existing.id);
    const res = await api("PUT", `/api/users/${existing.id}/inbounds`, {
      inboundIds: links.map((l) => l.inboundId),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { resync?: unknown };
    expect(body.resync).toBeUndefined();
  });
});
