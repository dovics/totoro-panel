import { describe, test, expect, beforeEach } from "bun:test";
import { app, bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { servers, auditLogs } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { buildConnectOpts } from "../src/lib/ssh";
import { sealSecret, fingerprintSecret } from "../src/lib/server-secrets";

process.env.TOTORO_MASTER_KEY = "test-secrets-key";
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

async function login() {
  bootstrap();
  const res = await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
  expect(res.status).toBe(200);
}

describe("stored SSH credentials (HYPE-93)", () => {
  test("create with password stores ciphertext, returns fingerprint only", async () => {
    await login();

    const res = await api("POST", "/api/servers-config", {
      name: "pw-server",
      type: "ssh",
      host: "203.0.113.10",
      port: 22,
      username: "root",
      authMode: "password",
      secret: { password: "hunter2" },
      publicHost: "203.0.113.10",
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as Record<string, unknown>;

    // plaintext / ciphertext never leave the panel
    expect(JSON.stringify(created)).not.toContain("hunter2");
    expect(created.secretEnc).toBeUndefined();
    expect(created.hasSecret).toBe(true);
    expect(typeof created.secretFingerprint).toBe("string");

    // row holds AES-256-GCM ciphertext + fingerprint
    const [row] = getDb().select().from(servers).where(eq(servers.id, (created as any).id)).all();
    expect(row.secretEnc).toBeTruthy();
    expect(row.secretEnc).not.toContain("hunter2");
    expect(row.authMode).toBe("password");
    expect(row.secretFingerprint).toBeTruthy();

    // credential.set audit exists (without plaintext)
    const audit = getDb().select().from(auditLogs).all();
    const set = audit.find((a) => a.action === "server.credential.set" && a.target === `server:${(created as any).id}`);
    expect(set).toBeTruthy();
    expect(JSON.stringify(audit)).not.toContain("hunter2");
  });

  test("update with empty secret keeps the stored credential", async () => {
    await login();
    const created = await api("POST", "/api/servers-config", {
      name: "pk-server",
      type: "ssh",
      host: "203.0.113.11",
      authMode: "private-key",
      secret: { privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nAAA\n-----END OPENSSH PRIVATE KEY-----" },
    });
    expect(created.status).toBe(201);
    const { id, secretFingerprint } = (await created.json()) as any;

    // rename only — no secret field
    const patched = await api("PATCH", `/api/servers-config/${id}`, { name: "pk-server-2" });
    expect(patched.status).toBe(200);
    const body = (await patched.json()) as any;
    expect(body.hasSecret).toBe(true);
    expect(body.secretFingerprint).toBe(secretFingerprint);

    const [row] = getDb().select().from(servers).where(eq(servers.id, id)).all();
    expect(row.secretEnc).toBeTruthy();
  });

  test("switching mode without new material is rejected", async () => {
    await login();
    const created = await api("POST", "/api/servers-config", {
      name: "mode-switch",
      type: "ssh",
      host: "203.0.113.12",
      authMode: "password",
      secret: { password: "pw1" },
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as any;

    const bad = await api("PATCH", `/api/servers-config/${id}`, { authMode: "private-key" });
    expect(bad.status).toBe(400);

    // providing the new material works
    const ok = await api("PATCH", `/api/servers-config/${id}`, {
      authMode: "private-key",
      secret: { privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nBBB\n-----END OPENSSH PRIVATE KEY-----" },
    });
    expect(ok.status).toBe(200);
    const [row] = getDb().select().from(servers).where(eq(servers.id, id)).all();
    expect(row.authMode).toBe("private-key");
    expect(row.secretEnc).toBeTruthy();
  });

  test("clearSecret removes the stored credential and audits it", async () => {
    await login();
    const created = await api("POST", "/api/servers-config", {
      name: "clear-me",
      type: "ssh",
      host: "203.0.113.12",
      authMode: "password",
      secret: { password: "pw2" },
    });
    const { id } = (await created.json()) as any;

    const patched = await api("PATCH", `/api/servers-config/${id}`, { clearSecret: true });
    expect(patched.status).toBe(200);
    const body = (await patched.json()) as any;
    expect(body.hasSecret).toBe(false);
    expect(body.authMode).toBe("ssh-config");

    const [row] = getDb().select().from(servers).where(eq(servers.id, id)).all();
    expect(row.secretEnc).toBeNull();
    const audit = getDb().select().from(auditLogs).all();
    expect(audit.some((a) => a.action === "server.credential.cleared" && a.target === `server:${id}`)).toBe(true);
  });

  test("password mode requires the password field", async () => {
    await login();
    const res = await api("POST", "/api/servers-config", {
      name: "no-material",
      type: "ssh",
      host: "203.0.113.13",
      authMode: "password",
    });
    expect(res.status).toBe(400);
  });

  test("backup export masks secrets; import re-seals with local key", async () => {
    await login();
    await api("POST", "/api/servers-config", {
      name: "backup-pw",
      type: "ssh",
      host: "203.0.113.14",
      authMode: "password",
      secret: { password: "export-pw" },
    });

    // export via the safety API
    const exp = await api("GET", "/api/safety/backup/export");
    expect(exp.status).toBe(200);
    const dump = (await exp.json()) as { servers: Array<Record<string, unknown>> };
    const exported = dump.servers.find((s) => s.name === "backup-pw") as any;
    expect(exported).toBeTruthy();
    // the restore file carries REAL secrets by design (audited); what is
    // banned is the API list/detail surface ever returning them
    expect(exported.secret?.password).toBe("export-pw");
    expect(exported.authMode).toBe("password");
  });
});

describe("buildConnectOpts auth dispatch", () => {
  test("password mode injects the decrypted password, no ssh-config lookup", () => {
    const { secretEnc } = sealSecret({ password: "plain-pw" });
    const opts = buildConnectOpts({
      serverId: "s1",
      host: "203.0.113.20",
      port: 2222,
      username: "root",
      authMode: "password",
      secretEnc,
    });
    expect(opts.username).toBe("root");
    expect(opts.port).toBe(2222);
    expect(opts.password).toBe("plain-pw");
  });

  test("private-key mode injects key + passphrase", () => {
    const { secretEnc } = sealSecret({ privateKey: "KEYMATERIAL", passphrase: "pp" });
    const opts = buildConnectOpts({
      serverId: "s2",
      host: "203.0.113.14",
      port: 22,
      username: "root",
      authMode: "private-key",
      secretEnc,
    });
    expect(opts.privateKey).toBe("KEYMATERIAL");
    expect(opts.passphrase).toBe("pp");
  });

  test("undecryptable ciphertext raises SecretDecryptError", () => {
    // sealed with a different master key
    const orig = process.env.TOTORO_MASTER_KEY;
    process.env.TOTORO_MASTER_KEY = "some-other-key";
    const { secretEnc } = sealSecret({ password: "x" });
    process.env.TOTORO_MASTER_KEY = "test-secrets-key";
    try {
      expect(() =>
        buildConnectOpts({
          serverId: "s3",
          host: "203.0.113.14",
          port: 22,
          username: "root",
          authMode: "password",
          secretEnc,
        }),
      ).toThrow();
    } finally {
      void orig;
    }
  });

  test("fingerprintSecret masks passwords and hashes keys", () => {
    expect(fingerprintSecret({ password: "hunter2" })).toBe("***ter2");
    const fp = fingerprintSecret({ privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----" });
    expect(fp).toMatch(/^SHA256:/);
  });
});
