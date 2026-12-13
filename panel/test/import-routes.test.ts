import { describe, test, expect, beforeEach, spyOn } from "bun:test";
import { app, bootstrap } from "../src/index";
import { resetDb } from "./helpers";
import { getDb } from "../src/db";
import { servers, inbounds, users, userInbound, auditLogs } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { decrypt } from "../src/lib/crypto";
import { realityKeypairLocal } from "../src/singbox/generate";
import type { Connection } from "../src/lib/remote";

process.env.TOTORO_MASTER_KEY = "test-import-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-data";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";

/**
 * Route-level tests for the import endpoints. The SSH layer
 * (lib/remote#connectRemote) is spied to return canned exec results —
 * no network access; the rest of the pipeline (parser, cache, tx
 * writes, audit) runs for real.
 */

const kp = realityKeypairLocal();

const REMOTE_CONFIG = {
  log: { level: "info" },
  inbounds: [
    {
      type: "vless",
      tag: "legacy-vless",
      listen: "::",
      listen_port: 8443,
      users: [
        { name: "alice", uuid: "u-uuid-alice", flow: "xtls-rprx-vision" },
        { name: "bob", uuid: "u-uuid-bob", flow: "xtls-rprx-direct" },
      ],
      tls: {
        enabled: true,
        server_name: "www.apple.com",
        reality: { enabled: true, private_key: kp.privateKey, short_id: ["abcd1234"] },
      },
    },
    {
      type: "hysteria2",
      tag: "legacy-hy2",
      listen_port: 9999,
      users: [{ name: "alice", password: "alice-hy2-pw" }],
      obfs: { type: "salamander", password: "obfs-pw" },
      tls: { enabled: true, certificate_path: "/etc/ssl/cert.pem", key_path: "/etc/ssl/key.pem" },
    },
    {
      type: "shadowsocks",
      tag: "ss-old",
      listen_port: 8388,
      password: "sspass",
    },
  ],
  outbounds: [{ type: "direct", tag: "direct" }],
};

const REMOTE_UNIT = "[Unit]\n# Managed by totoro-panel. Do not edit manually.\n[Service]\nExecStart=/usr/local/bin/sing-box run";

type ExecOut = { code: number; stdout: string; stderr: string };

/** Exec results keyed by the `cat` path each command reads. */
function fakeExecMap(configJson: string, unit: string | null, pems: Record<string, string>): Map<string, ExecOut> {
  const m = new Map<string, ExecOut>();
  m.set("/etc/sing-box/config.json", { code: 0, stdout: configJson, stderr: "" });
  if (unit !== null) m.set("/etc/systemd/system/sing-box.service", { code: 0, stdout: unit, stderr: "" });
  for (const [p, content] of Object.entries(pems)) {
    m.set(p, { code: 0, stdout: content, stderr: "" });
  }
  return m;
}

function spyConnectRemote(execMap: Map<string, ExecOut>) {
  const fakeConnection: Connection = {
    conn: {} as Connection["conn"],
    exec: async (command: string) => {
      // `cat <path> ...` commands resolve against the map; every other
      // deploy/install command is accepted: non-cat status probes report
      // plausible values (systemctl is-active → "active"), the rest silently
      // succeed (mkdir, mv, sing-box check, …).
      if (command.startsWith("cat ")) {
        const path = command.replace(/^cat\s+'?/, "").replace(/'? 2>\/dev\/null.*$/, "").replace(/'$/, "");
        const hit = execMap.get(path);
        if (!hit) return { code: 1, stdout: "", stderr: "no such file" };
        return hit;
      }
      if (command.includes("systemctl is-active")) return { code: 0, stdout: "active\n", stderr: "" };
      if (command.includes("systemctl is-enabled")) return { code: 0, stdout: "enabled\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    writeFile: async () => ({ code: 0, stdout: "", stderr: "" }),
    close: () => {},
  };
  const mod = require("../src/lib/remote");
  return spyOn(mod, "connectRemote").mockImplementation(async () => fakeConnection);
}

async function mkSshServer(name: string): Promise<string> {
  const id = `srv-${name}`;
  getDb()
    .insert(servers)
    .values({ id, name, type: "ssh", host: "203.0.113.10", authMode: "ssh-config" })
    .run();
  return id;
}

/** Login once and reuse the session cookie for admin-authenticated calls. */
let cookie = "";
async function login() {
  const res = await app.request("http://localhost/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "admin123" }),
  });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  expect(res.status).toBe(200);
}

/** Call an admin-authenticated endpoint on the shared app instance. */
async function call(method: string, path: string, body?: unknown) {
  return app.request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

beforeEach(async () => {
  resetDb();
  bootstrap();
  await login();
});

describe("POST /api/servers/:id/import/preview", () => {
  test("returns masked plan + previewId and audits the read", async () => {
    await mkSshServer("p1");
    const spy = spyConnectRemote(fakeExecMap(JSON.stringify(REMOTE_CONFIG), REMOTE_UNIT, {
      "/etc/ssl/cert.pem": "-----BEGIN CERTIFICATE-----\nCERT_PEM\n-----END CERTIFICATE-----",
      "/etc/ssl/key.pem": "-----BEGIN PRIVATE KEY-----\nKEY_PEM\n-----END PRIVATE KEY-----",
    }));
    const res = await call("POST", "/api/servers/srv-p1/import/preview");
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      previewId: string;
      plan: {
        inbounds: Array<{ tag: string; level: string; config: Record<string, unknown>; users: Array<{ username: string; uuid?: string; password?: string }> }>;
        unmapped: Array<{ name: string }>;
        managed: { managed: boolean };
      };
    };
    expect(json.ok).toBe(true);
    expect(json.previewId).toBeString();
    expect(json.plan.inbounds).toHaveLength(2);
    // fetched PEMs landed in the plan
    const hy2 = json.plan.inbounds.find((i) => i.tag === "legacy-hy2")!;
    expect(hy2.config.tlsCert).toBe("***PEM***");
    expect(hy2.config.tlsKey).toBe("***" + "PRIVATE KEY-----\nKEY_PEM\n-----END PRIVATE KEY-----".slice(-4));
    // credentials masked, public key visible
    const vless = json.plan.inbounds.find((i) => i.tag === "legacy-vless")!;
    expect(vless.config.realityPrivateKey).toBe("***" + kp.privateKey.slice(-4));
    expect(vless.config.realityPublicKey).toBe(kp.publicKey);
    expect(vless.users[0]!.uuid).toBe("***lice");
    // shadowsocks reported as unmapped
    expect(json.plan.unmapped.some((u) => u.name.includes("shadowsocks"))).toBe(true);
    // managed detected via unit
    expect(json.plan.managed.managed).toBe(true);

    const audits = getDb().select().from(auditLogs).all().filter((a) => a.action === "server.import-preview");
    expect(audits.length).toBeGreaterThanOrEqual(1);
    spy.mockRestore();
  });

  test("SSH failure surfaces as 502 with the remote error", async () => {
    await mkSshServer("p2");
    const spy = spyConnectRemote(new Map()); // every cat fails
    const res = await call("POST", "/api/servers/srv-p2/import/preview");
    expect(res.status).toBe(502);
    const json = (await res.json()) as { error: string };
    expect(json.error).toMatch(/导入预览失败/);
    spy.mockRestore();
  });

  test("non-ssh server rejected", async () => {
    getDb()
      .insert(servers)
      .values({ id: "srv-local", name: "local", type: "local", authMode: "ssh-config" })
      .run();
    const res = await call("POST", "/api/servers/srv-local/import/preview");
    expect(res.status).toBe(400);
  });
});

describe("preview -> confirm -> deploy round trip", () => {
  test("confirm writes rows from the cached plan; deploy runs the pipeline", async () => {
    await mkSshServer("c1");
    const spy = spyConnectRemote(fakeExecMap(JSON.stringify(REMOTE_CONFIG), REMOTE_UNIT, {
      "/etc/ssl/cert.pem": "-----BEGIN CERTIFICATE-----\nCERT_PEM\n-----END CERTIFICATE-----",
      "/etc/ssl/key.pem": "-----BEGIN PRIVATE KEY-----\nKEY_PEM\n-----END PRIVATE KEY-----",
    }));

    // 1. preview
    const previewRes = await call("POST", "/api/servers/srv-c1/import/preview");
    const preview = (await previewRes.json()) as { previewId: string };
    expect(preview.previewId).toBeTruthy();

    // 2. confirm — skip bob, import both green inbounds
    const confirmRes = await call("POST", "/api/servers/srv-c1/import/confirm", {
      previewId: preview.previewId,
      importInboundIndexes: [0, 1],
      skipUsernames: ["bob"],
      deployAfter: true,
    });
    expect(confirmRes.status).toBe(200);
    const confirmed = (await confirmRes.json()) as { ok: boolean; importedInboundIds: string[]; importedUsernames: string[]; skippedUsers: string[] };
    expect(confirmed.ok).toBe(true);
    expect(confirmed.importedInboundIds).toHaveLength(2);
    expect(confirmed.skippedUsers).toEqual(["bob"]);

    const db = getDb();
    const srvInbs = db.select().from(inbounds).where(eq(inbounds.serverId, "srv-c1")).all();
    expect(srvInbs.map((i) => i.tag).sort()).toEqual(["legacy-hy2", "legacy-vless"]);
    // verbatim credential encrypted in the link
    const alice = db.select().from(users).where(eq(users.username, "alice")).all()[0]!;
    const link = db.select().from(userInbound).all().find((l) => l.userId === alice.id)!;
    const cred = JSON.parse(decrypt(link.credential)) as { uuid?: string };
    expect(cred.uuid).toBe("u-uuid-alice");

    // 3. deploy — mocked SSH accepts everything; render comes from imported rows
    const deployRes = await call("POST", "/api/servers/srv-c1/import/deploy");
    const deployJson = (await deployRes.json()) as { ok: boolean; stage?: string; error?: string; revision: number | null };
    if (deployRes.status !== 200) {
      console.log("DEPLOY FAIL:", deployJson.stage, deployJson.error);
    }
    expect(deployRes.status).toBe(200);
    const deployed = deployJson;
    expect(deployed.ok).toBe(true);
    expect(deployed.revision).toBeGreaterThan(0);

    // audit trail covers all three steps
    const actions = getDb().select().from(auditLogs).all().map((a) => a.action);
    expect(actions).toContain("server.import-preview");
    expect(actions).toContain("server.import-confirm");
    expect(actions).toContain("server.import-deploy");

    spy.mockRestore();
  });

  test("confirm with an unknown previewId fails without writing", async () => {
    await mkSshServer("c2");
    const res = await call("POST", "/api/servers/srv-c2/import/confirm", {
      previewId: "missing",
      importInboundIndexes: [0],
    });
    expect(res.status).toBe(500);
    const json = (await res.json()) as { ok: boolean; error: string };
    expect(json.ok).toBe(false);
    expect(json.error).toMatch(/预览已过期或不存在/);
    expect(getDb().select().from(inbounds).all()).toHaveLength(0);
  });
});
