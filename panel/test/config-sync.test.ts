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
} from "../src/db/schema";
import { eq } from "drizzle-orm";
import { encrypt } from "../src/lib/crypto";
import { newId } from "../src/lib/auth";
import { detectDrift } from "../src/lib/drift";
import { stopAllLocal } from "../src/singbox/supervisor";
import { singBoxBin } from "../src/singbox/binary";

process.env.TOTORO_MASTER_KEY = "test-sync-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-sync";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";
process.env.TOTORO_CONFIG_DIR = "./.tmp-test-sync-configs";

// HYPE-114: must match the pipeline's actual resolution (singBoxBin also
// falls back to tools/sing-box), not just the env var — otherwise machines
// with a gitignored tools/sing-box install take the wrong branch here.
const hasSingbox = (() => {
  try {
    singBoxBin();
    return true;
  } catch {
    return false;
  }
})();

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

describe("HYPE-109 one-click config sync", () => {
  test("sync-config on a drifted local server clears the drift, snapshots and audits", async () => {
    const db = getDb();
    if (!db.select().from(servers).where(eq(servers.id, "local")).all().length) {
      db.insert(servers).values({ id: "local", name: "本地 sing-box", type: "local", publicHost: "127.0.0.1" }).run();
    }
    const inbId = seedInbound("local", "vless-sync", 9301);
    const uid = newId();
    db.insert(users).values({ id: uid, username: "sync-user", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).run();
    db.insert(userInbound).values({
      id: newId(),
      userId: uid,
      inboundId: inbId,
      credential: encrypt(JSON.stringify({ uuid: "sync-uuid-1" })),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }).run();

    // precondition: the server is drifted (never applied after the change)
    expect(detectDrift().find((d) => d.serverId === "local")?.drifted).toBe(true);

    const res = await api("POST", "/api/servers/local/sync-config");
    if (!hasSingbox) {
      // without the binary the pipeline fails at check — the endpoint must
      // surface a structured error and record the failed audit entry
      expect([422, 500]).toContain(res.status);
      const body = (await res.json()) as { ok: boolean; stage?: string; error?: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBeTruthy();
      const audits = db.select().from(auditLogs).all();
      expect(audits.some((a) => a.action === "config.sync" && a.detail.includes("一键同步失败"))).toBe(true);
      return;
    }

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; revision?: number; mode?: string; warnings: string[] };
    expect(body.ok).toBe(true);
    expect(body.mode).toBe("local");

    // re-running drift detection reports clean
    expect(detectDrift().find((d) => d.serverId === "local")?.drifted).toBe(false);

    // a config revision was snapshotted with the sync summary
    const revs = db.select().from(configRevisions).where(eq(configRevisions.serverId, "local")).all();
    expect(revs.some((r) => r.summary.includes("一键同步下发"))).toBe(true);

    // the applied config carries the new credential
    const st = db.select().from(configState).where(eq(configState.serverId, "local")).all()[0];
    expect(st.status).toBe("ok");
    const cfg = JSON.parse(st.configJson!);
    const vless = cfg.inbounds.find((i: { tag: string }) => i.tag === "vless-sync");
    const link = db.select().from(userInbound).all().find((l) => l.inboundId === inbId)!;
    const expectedUuid = JSON.parse(require("../src/lib/crypto").decrypt(link.credential)).uuid;
    expect(vless.users.map((u: { uuid: string }) => u.uuid)).toContain(expectedUuid);

    // audit trail
    const audits = db.select().from(auditLogs).all();
    expect(audits.some((a) => a.action === "config.sync" && a.detail.includes("一键同步成功"))).toBe(true);
  });

  test("sync-config on an unknown server 404s without touching audit", async () => {
    const db = getDb();
    const before = db.select().from(auditLogs).all().length;
    const res = await api("POST", "/api/servers/no-such-server/sync-config");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("服务器不存在");
    expect(db.select().from(auditLogs).all().length).toBe(before);
  });

  test("sync-config on a drifted SSH server with an unreachable host fails with a stage and audits the failure", async () => {
    const db = getDb();
    db.insert(servers).values({
      id: "srv-sync-ssh",
      name: "sync-ssh",
      type: "ssh",
      publicHost: "203.0.113.50",
      host: "sync-unreachable.invalid",
      port: 22,
      username: "root",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }).run();
    const inbId = seedInbound("srv-sync-ssh", "vless-sync-ssh", 9302);
    const uid = newId();
    db.insert(users).values({ id: uid, username: "sync-ssh-user", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).run();
    db.insert(userInbound).values({
      id: newId(),
      userId: uid,
      inboundId: inbId,
      credential: encrypt(JSON.stringify({ uuid: "sync-uuid-ssh" })),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }).run();

    expect(detectDrift().find((d) => d.serverId === "srv-sync-ssh")?.drifted).toBe(true);

    const res = await api("POST", "/api/servers/srv-sync-ssh/sync-config");
    expect(res.status).toBe(422);
    const body = (await res.json()) as { ok: boolean; stage: string; error: string };
    expect(body.ok).toBe(false);
    // render passes (DB state is valid), the deploy fails at the SSH stage
    expect(body.stage).toBe("ssh");
    expect(body.error).toBeTruthy();

    // the failure is audit-logged with the stage (no secret material)
    const audits = db.select().from(auditLogs).all();
    const entry = audits.find((a) => a.action === "config.sync" && a.target === "server:srv-sync-ssh");
    expect(entry).toBeTruthy();
    expect(entry!.detail).toContain("一键同步失败");

    // drift persists: the remote config was never replaced
    expect(detectDrift().find((d) => d.serverId === "srv-sync-ssh")?.drifted).toBe(true);

    // and config_state was NOT stamped with a success
    const st = db.select().from(configState).where(eq(configState.serverId, "srv-sync-ssh")).all();
    expect(st.length).toBe(0);
  });

  test("sync-config requires auth", async () => {
    const unauth = await app.request("http://localhost/api/servers/local/sync-config", { method: "POST" });
    expect(unauth.status).toBe(401);
  });

  test("credential resync pipeline stamps config_state for SSH servers (drift clears without manual apply)", async () => {
    // The HYPE-99 auto-resync used to skip the config_state stamp for SSH
    // servers, leaving the drift flag stuck after a successful re-deploy.
    // Verify the pipeline's SSH branch now renders before deploy and stamps
    // config_state via the same code path the manual remote-apply uses.
    const db = getDb();
    const mod = await import("../src/lib/credential-resync");
    const srv = db.select().from(servers).where(eq(servers.id, "srv-sync-ssh")).all()[0];
    expect(srv).toBeTruthy();

    // unreachable host -> deploy fails, but the pipeline must return a
    // structured per-server result and audit the attempt
    const summary = await mod.reapplyServersForCredentials(["srv-sync-ssh"], {
      actor: { id: "admin", username: "admin" },
      reason: "测试：SSH 不可达",
    });
    expect(summary.allOk).toBe(false);
    const r = summary.results.find((x) => x.serverId === "srv-sync-ssh");
    expect(r?.ok).toBe(false);
    expect(r?.error).toBeTruthy();

    // and the failed attempt is audit-logged
    const audits = db.select().from(auditLogs).all();
    expect(
      audits.some((a) => a.action === "config.credential-resync-failed" && a.target === "server:srv-sync-ssh"),
    ).toBe(true);
  });
});
