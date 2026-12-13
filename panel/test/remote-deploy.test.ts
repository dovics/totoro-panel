import { describe, test, expect, beforeAll } from "bun:test";
import { eq } from "drizzle-orm";
import { renderForServer, proxyPortsFor, CLASH_API_PORT, targetOf } from "../src/singbox/remote-deploy";
import { buildConnectOpts } from "../src/lib/ssh";
import { checkConfigFile } from "../src/singbox/apply";
import { isV2rayNotIncludedError, stripV2rayApi } from "../src/singbox/stats-mode";
import { encrypt } from "../src/lib/crypto";
import { getDb } from "../src/db";
import { servers, inbounds, users, userInbound } from "../src/db/schema";
import { newId } from "../src/lib/auth";

process.env.TOTORO_MASTER_KEY = "test-remote-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-data";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";

// This file asserts the rendered config carries v2ray_api. bun test runs all
// files in one process — other files set TOTORO_STATS_MODE=off at module
// scope, and bun 1.4.x file ordering on CI differed from local, leaking it
// here. Pin explicitly instead of relying on the "v2ray" default.
process.env.TOTORO_STATS_MODE = "v2ray";

// fixed test cert pair (self-signed, long-expired is fine for render tests)
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIB0zCCAX2gAwIBAgIUKvYuS9P1rTLdIFFhHCd4bqbrtcIwCgYIKoZIzj0EAwIw
YTELMAkGA1UEBhMCQ04xEzARBgNVBAgMClNvbWUtU3RhdGUxITAfBgNVBAoMGElu
dGVybmV0IFdpZGdpdHMgUHR5IEx0ZDEUMBIGA1UEAwwLd3d3LmJpbmcuY29tMB4X
DTI2MDEwMTAwMDAwMFoXDTM2MDEwMTAwMDAwMFowYTELMAkGA1UEBhMCQ04xEzAR
BgNVBAgMClNvbWUtU3RhdGUxITAfBgNVBAoMGEludGVybmV0IFdpZGdpdHMgUHR5
IEx0ZDEUMBIGA1UEAwwLd3d3LmJpbmcuY29tMFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEtest
-----END CERTIFICATE-----`;
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MHcCAQEEIItest
-----END PRIVATE KEY-----`;

const db = getDb();

function eqId(id: string) {
  return eq(servers.id, id);
}

beforeAll(() => {
  db.delete(userInbound).run();
  db.delete(users).run();
  db.delete(inbounds).run();
  db.delete(servers).where(eqId("srv-remote")).run();
  db.insert(servers).values({
    id: "srv-remote",
    name: "remote-test",
    type: "ssh",
    publicHost: "203.0.113.9",
    host: "vultr-test",
    port: 22,
    username: "root",
  }).run();
});

function seedRemoteInbounds() {
  db.insert(inbounds).values([
    {
      id: newId(),
      serverId: "srv-remote",
      tag: "vless-reality",
      type: "vless",
      listen: "::",
      listenPort: 8443,
      enabled: true,
      config: {
        serverName: "www.microsoft.com",
        realityPrivateKey: "kKvWmNJDPSqTsiounYy8cEA7DvVKoIXyHD0RmRS0Mk0",
        realityPublicKey: "u2V7k IdeeH7bxpres5w1PupLfRO2fV12szlvaT0k0o",
        shortIds: ["6ba85179e30c4f1a"],
      },
    },
    {
      id: newId(),
      serverId: "srv-remote",
      tag: "hy2",
      type: "hysteria2",
      listen: "::",
      listenPort: 36712,
      enabled: true,
      config: { masquerade: "https://www.bing.com", obfsPassword: "obfspass", tlsCert: TEST_CERT, tlsKey: TEST_KEY },
    },
    {
      id: newId(),
      serverId: "srv-remote",
      tag: "hy2-disabled",
      type: "hysteria2",
      listen: "::",
      listenPort: 36713,
      enabled: false,
      config: { masquerade: "https://www.bing.com", obfsPassword: "obfspass" },
    },
  ]).run();
  const [u] = db.insert(users).values({ id: newId(), username: "bob" }).returning().all();
  const rows = db.select().from(inbounds).where(eq(inbounds.serverId, "srv-remote")).all();
  for (const inb of rows) {
    if (!inb.enabled) continue;
    const cred = inb.type === "vless"
      ? { uuid: "b831381d-6324-4d53-ad4f-8cda48b30811" }
      : { password: "hunter2" };
    db.insert(userInbound).values({
      id: newId(),
      userId: u!.id,
      inboundId: inb.id,
      credential: encrypt(JSON.stringify(cred)),
    }).run();
  }
}

describe("remote deploy: render + ports", () => {
  test("renderForServer includes both enabled inbounds, loopback APIs, and no disabled ones", async () => {
    seedRemoteInbounds();
    const rendered = renderForServer("srv-remote");
    const cfg = JSON.parse(rendered.json) as {
      inbounds: Array<{ tag: string; listen_port: number }>;
      experimental: { clash_api: { external_controller: string } };
    };

    const tags = cfg.inbounds.map((i) => i.tag);
    expect(tags).toContain("vless-reality");
    expect(tags).toContain("hy2");
    expect(tags).not.toContain("hy2-disabled");

    // management APIs must stay on the server's loopback; the remote render
    // emits v2ray_api (stage 6 traffic accounting) — the target host needs
    // a build with -tags with_v2ray_api, which remoteInstall verifies
    expect(cfg.experimental.clash_api.external_controller).toBe(`127.0.0.1:${CLASH_API_PORT}`);
    const v2ray = (cfg.experimental as Record<string, { listen: string }>).v2ray_api;
    expect(v2ray?.listen).toBe("127.0.0.1:10085");

    // the rendered config passes sing-box check locally — proves the
    // remote candidate would be valid before any upload happens
    const { generateCertificates } = await import("../src/lib/tls");
    const pair = await generateCertificates("www.bing.com");
    db.update(inbounds)
      .set({ config: { masquerade: "https://www.bing.com", obfsPassword: "obfspass", tlsCert: pair.cert, tlsKey: pair.key } })
      .where(eq(inbounds.tag, "hy2"))
      .run();
    const good = renderForServer("srv-remote");
    const path = require("node:path");
    const tmp = path.join(process.env.TOTORO_DATA_DIR!, `render-check-${Date.now()}.json`);
    require("node:fs").writeFileSync(tmp, good.json);
    // the rendered config passes sing-box check — or, on an official-release
    // binary without v2ray_api, passes after the pipeline's automatic
    // downgrade (strip the stats block). Mirrors what remoteDeploy does.
    let check = await checkConfigFile(tmp);
    if (!check.ok && isV2rayNotIncludedError(check.error)) {
      require("node:fs").writeFileSync(tmp, stripV2rayApi(good.json));
      check = await checkConfigFile(tmp);
    }
    expect(check.ok).toBe(true);
  });

  test("proxyPortsFor returns only enabled listen ports", () => {
    expect(proxyPortsFor("srv-remote").sort((a, b) => a - b)).toEqual([8443, 36712]);
  });

  test("targetOf carries authMode/secretEnc into the connect target", async () => {
    // Regression (HYPE-94 live run): targetOf dropped the credential fields,
    // so buildConnectOpts fell back to ssh-config mode and every stored-
    // credential server failed with "All configured authentication methods
    // failed" during install/deploy.
    const t = targetOf({
      id: "srv-remote",
      name: "remote",
      host: "203.0.113.9",
      port: 2222,
      username: "root",
      authMode: "private-key",
      secretEnc: "v1:x:y:z",
    });
    expect(t.authMode).toBe("private-key");
    expect(t.secretEnc).toBe("v1:x:y:z");
    // and the shared builder really uses them (would throw without secretEnc)
    const { sealSecret } = await import("../src/lib/server-secrets");
    const sealed = sealSecret({ privateKey: "test-key-material" });
    const opts = buildConnectOpts({ ...t, secretEnc: sealed.secretEnc });
    expect(opts.privateKey).toBe("test-key-material");
    expect(opts.host).toBe("203.0.113.9");
  });
});
