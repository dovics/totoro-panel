import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { app, bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { configRevisions, auditLogs, inbounds, users, servers, configState } from "../src/db/schema";
import { resetDb } from "./helpers";

process.env.TOTORO_MASTER_KEY = "test-api-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-data";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";
process.env.TOTORO_CONFIG_DIR = "./.tmp-test-configs";

// Module-scope env in one file leaks to later files in bun's single test
// process — pin what this file needs and restore on exit.
const savedStatsMode = process.env.TOTORO_STATS_MODE;
process.env.TOTORO_STATS_MODE = "v2ray";
afterAll(() => {
  process.env.TOTORO_STATS_MODE = savedStatsMode;
});
process.env.TOTORO_CONFIG_DIR = "./.tmp-test-configs";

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
  bootstrap();
});

async function login() {
  const res = await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
  expect(res.status).toBe(200);
}

describe("config revisions & rollback", () => {
  test("apply snapshots a revision; rollback restores the previous config", async () => {
    await login();

    // create vless inbound + user
    const inb = await api("POST", "/api/inbounds", {
      serverId: "local",
      tag: "rev-vless",
      type: "vless",
      listenPort: 28443,
      config: { serverName: "www.microsoft.com", shortIds: ["abcdef12"] },
    });
    expect(inb.status).toBe(201);
    const inbound = (await inb.json()) as { id: string };
    const u = await api("POST", "/api/users", { username: "revuser", inboundIds: [inbound.id] });
    expect(u.status).toBe(201);

    // first apply -> r1
    const a1 = await api("POST", "/api/servers/local/apply");
    expect(a1.status).toBe(200);
    const a1body = (await a1.json()) as { ok: boolean; revision: number };
    expect(a1body.ok).toBe(true);
    expect(a1body.revision).toBe(1);

    // change inbound port -> second apply -> r2
    const patch = await api("PATCH", `/api/inbounds/${inbound.id}`, { listenPort: 28444 });
    expect(patch.status).toBe(200);
    const a2 = await api("POST", "/api/servers/local/apply");
    expect(a2.status).toBe(200);

    const list = await api("GET", "/api/servers/local/revisions");
    expect(list.status).toBe(200);
    const revs = (await list.json()) as { rev: number; kind: string; summary: string }[];
    expect(revs.length).toBe(2);
    expect(revs[0].rev).toBe(2);
    expect(revs[0].kind).toBe("apply");

    // revision detail is masked (no private key / uuid leak)
    const detail = await api("GET", "/api/servers/local/revisions/2");
    const detailBody = (await detail.json()) as { json: { inbounds: Array<Record<string, any>> } };
    const vlessJson = detailBody.json.inbounds.find((i) => i.type === "vless");
    expect(vlessJson.tls.reality.private_key).toBe("***");
    expect(vlessJson.users[0].uuid).toBe("***");

    // rollback to r1 -> config on disk back to port 28443, snapshot r3 taken
    const rb = await api("POST", "/api/servers/local/revisions/1/rollback");
    expect(rb.status).toBe(200);
    const rbBody = (await rb.json()) as { ok: boolean; restoredRev: number };
    expect(rbBody.ok).toBe(true);
    expect(rbBody.restoredRev).toBe(1);

    const onDisk = await Bun.file(`.tmp-test-configs/local/config.json`).text();
    expect(onDisk).toContain("28443");
    expect(onDisk).not.toContain("28444");

    const revs2 = (await (await api("GET", "/api/servers/local/revisions")).json()) as {
      rev: number;
      kind: string;
      summary: string;
    }[];
    expect(revs2[0].rev).toBe(4); // r3 pre-rollback snapshot + r4 rollback record
    expect(revs2[1].summary).toContain("回滚前自动快照");
    expect(revs2[0].kind).toBe("rollback");
    expect(revs2[0].summary).toContain("回滚到 r1");

    // audit trail covers the flow
    const audit = getDb().select().from(auditLogs).all();
    expect(audit.some((a) => a.action === "inbound.create")).toBe(true);
    expect(audit.some((a) => a.action === "config.apply")).toBe(true);
    expect(audit.some((a) => a.action === "config.rollback")).toBe(true);

    // cleanup
    await api("DELETE", `/api/users/${(await (await api("GET", "/api/users")).json())[0].id}`);
    await api("DELETE", `/api/inbounds/${inbound.id}`);
    await api("POST", "/api/servers/local/apply");
  }, 30_000);
});

describe("revision diff & reveal", () => {
  test("diff shows port change and masks; reveal is audited", async () => {
    await login();
    const inb = await api("POST", "/api/inbounds", {
      serverId: "local",
      tag: "diff-vless",
      type: "vless",
      listenPort: 28450,
      config: { serverName: "www.microsoft.com", shortIds: ["abcdef12"] },
    });
    const inbound = (await inb.json()) as { id: string };
    await api("POST", "/api/servers/local/apply");
    await api("PATCH", `/api/inbounds/${inbound.id}`, { listenPort: 28451 });
    await api("POST", "/api/servers/local/apply");

    const diff = await api("POST", "/api/servers/local/revisions/diff", { before: 1, after: 2 });
    expect(diff.status).toBe(200);
    const diffBody = (await diff.json()) as {
      lines: { kind: string; path: string; before?: string; after?: string }[];
      unified: string;
    };
    const portLine = diffBody.lines.find((l) => l.path.includes("listen_port"));
    expect(portLine).toBeTruthy();
    expect(portLine!.before).toBe("28450");
    expect(portLine!.after).toBe("28451");
    expect(diffBody.unified).toContain("28451");

    const reveal = await api("POST", "/api/servers/local/revisions/1/reveal");
    expect(reveal.status).toBe(200);
    const revealed = (await reveal.json()) as { json: { inbounds: Array<Record<string, any>> } };
    const vless = revealed.json.inbounds.find((i) => i.type === "vless");
    // real material visible in the reveal response
    expect(vless.tls.reality.private_key).not.toBe("***");
    expect(vless.users?.[0]?.uuid ?? "").not.toBe("***");
    // but the action is audited
    const audit = getDb().select().from(auditLogs).all();
    expect(audit.some((a) => a.action === "config.revision.reveal")).toBe(true);

    await api("DELETE", `/api/inbounds/${inbound.id}`);
  }, 30_000);
});

describe("audit query API", () => {
  test("pagination, action prefix and time filters", async () => {
    await login();
    // seed a couple of audit-worthy events
    await api("POST", "/api/inbounds", {
      serverId: "local",
      tag: "audit-inb",
      type: "vless",
      listenPort: 28460,
      config: { serverName: "www.microsoft.com", shortIds: ["abcdef12"] },
    });

    const all = await api("GET", "/api/audit?limit=1&page=1");
    expect(all.status).toBe(200);
    const page1 = (await all.json()) as { items: unknown[]; total: number; page: number; limit: number };
    expect(page1.items.length).toBe(1);
    expect(page1.page).toBe(1);
    expect(page1.total).toBeGreaterThanOrEqual(2);

    const filtered = await api("GET", "/api/audit?action=inbound.");
    const filteredBody = (await filtered.json()) as { items: { action: string }[] };
    expect(filteredBody.items.length).toBeGreaterThan(0);
    for (const item of filteredBody.items) expect(item.action.startsWith("inbound.")).toBe(true);

    const none = await api("GET", "/api/audit?from=2099-01-01T00:00:00Z");
    const noneBody = (await none.json()) as { items: unknown[]; total: number };
    expect(noneBody.total).toBe(0);

    const search = await api("GET", "/api/audit?q=audit-inb");
    const searchBody = (await search.json()) as { items: { target: string | null }[] };
    expect(searchBody.items.length).toBeGreaterThan(0);
  });
});

describe("backup export / import", () => {
  test("export contains real credentials; replace-import restores full state", async () => {
    await login();

    // build source state: inbound + user with membership
    const inb = await api("POST", "/api/inbounds", {
      serverId: "local",
      tag: "bkp-vless",
      type: "vless",
      listenPort: 28470,
      config: { serverName: "www.microsoft.com", shortIds: ["abcdef12"] },
    });
    const inbound = (await inb.json()) as { id: string; tag: string };
    await api("POST", "/api/users", { username: "bkpuser", inboundIds: [inbound.id] });

    // export
    const exp = await api("GET", "/api/safety/backup/export");
    expect(exp.status).toBe(200);
    const backup = (await exp.json()) as {
      version: number;
      inbounds: { tag: string; config: Record<string, unknown> }[];
      users: { username: string; memberships: { inboundTag: string; credential: { uuid?: string } }[] }[];
    };
    expect(backup.version).toBe(1);
    expect(backup.inbounds.length).toBe(1);
    // real private key present in export file
    const exportedCfg = backup.inbounds[0].config as { realityPrivateKey?: string };
    expect(exportedCfg.realityPrivateKey).toBeTruthy();
    expect(exportedCfg.realityPrivateKey).not.toBe("***");
    expect(backup.users[0].memberships[0].credential.uuid).toBeTruthy();

    // audit recorded the export
    expect(getDb().select().from(auditLogs).all().some((a) => a.action === "backup.export")).toBe(true);

    // wipe DB manually (simulating disaster), then replace-import
    const db = getDb();
    db.delete((await import("../src/db/schema")).userInbound).run();
    db.delete(users).run();
    db.delete(inbounds).run();
    db.delete(servers).run();

    const imp = await api("POST", "/api/safety/backup/import", { ...backup, mode: "replace" });
    expect(imp.status).toBe(200);
    const impBody = (await imp.json()) as { ok: boolean; mode: string };
    expect(impBody.ok).toBe(true);
    expect(impBody.mode).toBe("replace");

    // state restored: inbound re-attaches to the local instance (HYPE-106:
    // servers rows only come from SSH entries in the backup — this backup
    // has none), user, membership with same credential
    const restoredInb = db.select().from(inbounds).all();
    expect(restoredInb.map((i) => i.tag)).toContain("bkp-vless");
    expect(restoredInb[0].serverId).toBe("local");
    const restoredUsers = db.select().from(users).all();
    expect(restoredUsers.map((u) => u.username)).toContain("bkpuser");

    const share = await api("GET", "/api/users");
    const usersBody = (await share.json()) as { username: string; memberships: { shareLink: string | null }[] }[];
    const bkp = usersBody.find((u) => u.username === "bkpuser");
    expect(bkp?.memberships[0].shareLink).toContain("vless://");
    // uuid from the backup file was restored into the link
    expect(bkp?.memberships[0].shareLink).toContain(backup.users[0].memberships[0].credential.uuid!);

    // import audited + snapshot taken
    const audit = getDb().select().from(auditLogs).all();
    expect(audit.some((a) => a.action === "backup.import")).toBe(true);
    const revs = getDb().select().from(configRevisions).all();
    expect(revs.some((r) => r.kind === "import")).toBe(true);

    // cleanup
    await api("DELETE", "/api/inbounds/" + restoredInb.find((i) => i.tag === "bkp-vless")!.id);
  }, 30_000);
});
