import { describe, test, expect } from "bun:test";
import {
  parseRemoteConfig,
  deriveRealityPublicKey,
  sanitizeTag,
  sanitizeUsername,
  detectManaged,
  unitLooksManaged,
  fingerprint,
  type RawInbound,
} from "../src/singbox/import";
import { realityKeypairLocal } from "../src/singbox/generate";

// ---------- fixtures ----------------------------------------------------------

const kp = realityKeypairLocal();

/** Panel-shaped config (what our own renderer would deploy). */
const PANEL_RENDERED = {
  log: { level: "info", timestamp: true },
  experimental: { clash_api: { external_controller: "127.0.0.1:9090" } },
  inbounds: [
    {
      type: "vless",
      tag: "vless-reality",
      listen: "::",
      listen_port: 443,
      users: [{ name: "u_0f0e0d0c1111", uuid: "b831381d-6324-4d53-ad4f-8cda48b30811", flow: "xtls-rprx-vision" }],
      tls: {
        enabled: true,
        server_name: "www.microsoft.com",
        reality: {
          enabled: true,
          handshake: { server: "www.microsoft.com", server_port: 443 },
          private_key: kp.privateKey,
          short_id: ["6ba85179e30c4f1a"],
        },
      },
    },
    {
      type: "hysteria2",
      tag: "hysteria2",
      listen: "::",
      listen_port: 36712,
      users: [{ name: "u_0f0e0d0c1111", password: "hy2pass" }],
      tls: { enabled: true, server_name: "www.bing.com", certificate: "CERT_PEM", key: "KEY_PEM" },
      obfs: { type: "salamander", password: "obfspass" },
      masquerade: "https://www.bing.com",
    },
  ],
  outbounds: [{ type: "direct", tag: "direct" }],
};

/** Hand-written config: non-vision flow, path certs, odd tags, missing names. */
const HANDWRITTEN = {
  log: { level: "warn" },
  inbounds: [
    {
      type: "vless",
      tag: "my proxy main!",
      listen: "0.0.0.0",
      listen_port: 8443,
      users: [
        { name: "alice", uuid: "u-uuid-1", flow: "xtls-rprx-vision" },
        { name: "bob", uuid: "u-uuid-2", flow: "xtls-rprx-direct" },
        { uuid: "u-uuid-3" },
      ],
      tls: {
        enabled: true,
        server_name: "www.apple.com",
        reality: { enabled: true, private_key: kp.privateKey, short_id: ["abcd1234"] },
      },
    },
    {
      type: "hysteria2",
      tag: "hy2-legacy",
      listen_port: 9999,
      users: [{ name: "alice", password: "alice-hy2" }],
      obfs: { type: "salamander", password: "obfs-secret" },
      masquerade: "https://news.example.com",
      tls: { enabled: true, certificate_path: "/etc/ssl/fullchain.pem", key_path: "/etc/ssl/privkey.pem" },
    },
  ],
  outbounds: [{ type: "direct", tag: "direct" }],
};

const WITH_UNSUPPORTED = {
  inbounds: [
    ...HANDWRITTEN.inbounds,
    {
      type: "shadowsocks",
      tag: "ss-old",
      listen_port: 8388,
      method: "2022-blake3-aes-256-gcm",
      password: "sspass",
    },
    { type: "trojan", tag: "trj", listen_port: 9443, users: [{ name: "carol", password: "cpw" }] },
  ],
  outbounds: [
    { type: "direct", tag: "direct" },
    { type: "shadowsocks", tag: "ss-out", server: "x", server_port: 1 },
  ],
  route: { rules: [{ protocol: "dns", outbound: "dns-out" }] },
  dns: { servers: ["local"] },
};

// ---------- pure crypto ---------------------------------------------------------

describe("deriveRealityPublicKey", () => {
  test("round-trips the local keypair generator", () => {
    expect(deriveRealityPublicKey(kp.privateKey)).toBe(kp.publicKey);
  });

  test("rejects malformed keys", () => {
    expect(() => deriveRealityPublicKey("AAA=")).toThrow(/长度异常/);
    // a 32-byte key of all 0x07 bytes: X25519 clamps, so this may or may not
    // throw — both outcomes are fine as long as it doesn't corrupt state
    const bad = Buffer.alloc(32, 7).toString("base64url");
    try {
      const pk = deriveRealityPublicKey(bad);
      expect(pk).toBeTypeOf("string");
      expect(pk.length).toBe(43);
    } catch (e) {
      expect((e as Error).message).toMatch(/私钥无效|无法推导|expected|Invalid/i);
    }
  });
});

describe("sanitize helpers", () => {
  test("tag rules: charset, length, collisions", () => {
    const used = new Set<string>();
    expect(sanitizeTag("ok-tag_1", used).tag).toBe("ok-tag_1");
    expect(sanitizeTag("has spaces!!", used).tag).toBe("has-spaces!");
    expect(sanitizeTag("x".repeat(80), used).tag.length).toBe(64);
    expect(sanitizeTag("", used).tag).toBe("imported-inbound");
    used.add("vless-reality");
    const dup = sanitizeTag("vless-reality", used);
    expect(dup.tag).toBe("vless-reality-2");
    // username-level: same remote name seen twice keeps the first occurrence
    // (`alice` once used, the second occurrence becomes alice-2 in the plan)
  });

  test("username dedupe", () => {
    const used = new Set(["alice"]);
    expect(sanitizeUsername("alice", used)).toBe("alice-2");
    expect(sanitizeUsername("", used)).toBe("imported");
  });

  test("fingerprint keeps only the tail", () => {
    expect(fingerprint("supersecret")).toBe("***cret");
    expect(fingerprint(undefined)).toBeNull();
  });
});

// ---------- managed detection ----------------------------------------------------

describe("detectManaged", () => {
  test("systemd unit marks managed", () => {
    expect(unitLooksManaged("# Managed by totoro-panel. Do not edit manually.")).toBe(true);
    const r = parseRemoteConfig({
      configText: JSON.stringify(PANEL_RENDERED),
      systemdUnit: "# Managed by totoro-panel. Do not edit manually.",
    });
    expect(r.managed.managed).toBe(true);
  });

  test("u_* users + direct-only outbounds mark managed", () => {
    const r = parseRemoteConfig({ configText: JSON.stringify(PANEL_RENDERED) });
    expect(r.managed.managed).toBe(true);
    expect(r.managed.reason).toMatch(/面板渲染结果一致|走正常部署/);
  });

  test("hand-written configs are not managed", () => {
    const r = parseRemoteConfig({ configText: JSON.stringify(HANDWRITTEN) });
    expect(r.managed.managed).toBe(false);
  });
});

// ---------- the three fixture classes ---------------------------------------------

describe("parseRemoteConfig — panel-rendered sample", () => {
  const plan = parseRemoteConfig({ configText: JSON.stringify(PANEL_RENDERED) });

  test("two importable inbounds, no warnings on the vless", () => {
    expect(plan.inbounds).toHaveLength(2);
    expect(plan.inbounds[0]!.level).toBe("ok");
    expect(plan.inbounds[0]!.config.realityPrivateKey).toBe(kp.privateKey);
    expect(plan.inbounds[0]!.config.realityPublicKey).toBe(kp.publicKey);
    expect(plan.unmapped).toHaveLength(0);
  });

  test("credentials preserved verbatim", () => {
    expect(plan.inbounds[0]!.users[0]!.uuid).toBe("b831381d-6324-4d53-ad4f-8cda48b30811");
    expect(plan.inbounds[1]!.users[0]!.password).toBe("hy2pass");
    expect(plan.inbounds[1]!.config.obfsPassword).toBe("obfspass");
  });
});

describe("parseRemoteConfig — hand-written sample", () => {
  const plan = parseRemoteConfig({ configText: JSON.stringify(HANDWRITTEN) });

  test("tag sanitized, users classified, cross-inbound same-name shared", () => {
    expect(plan.inbounds).toHaveLength(2);
    expect(plan.inbounds[0]!.tag).toBe("my-proxy-main");
    expect(plan.inbounds[0]!.warnings.some((w) => w.includes("改名为"))).toBe(true);

    const alice = plan.inbounds[0]!.users.find((u) => u.remoteName === "alice")!;
    expect(alice.uuid).toBe("u-uuid-1");
    expect(alice.level).toBe("ok");

    const bob = plan.inbounds[0]!.users.find((u) => u.remoteName === "bob")!;
    expect(bob.warnings.some((w) => w.includes("xtls-rprx-direct"))).toBe(true);
    expect(bob.level).toBe("warn");

    // 3 users on vless (alice/bob/unnamed) + alice again on hy2 (same name
    // already used) -> the unnamed one lands at imported-3
    const unnamed = plan.inbounds[0]!.users.find((u) => u.remoteName === null)!;
    expect(unnamed.username).toBe("imported-3");

    // alice also appears on the hysteria2 inbound -> second occurrence gets
    // alice-2 (planned usernames are unique across the whole plan)
    const aliceHy2 = plan.inbounds[1]!.users.find((u) => u.remoteName === "alice")!;
    expect(aliceHy2.username).toBe("alice-2");
    expect(aliceHy2.password).toBe("alice-hy2");
  });

  test("reality public key derived from private key", () => {
    expect(plan.inbounds[0]!.config.realityPublicKey).toBe(kp.publicKey);
  });

  test("path-based TLS becomes a fetch request; failed fetch degrades to warn", () => {
    expect(plan.inbounds[1]!.config.tlsCert).toBeUndefined();
    expect(plan.inbounds[1]!.level).toBe("warn");

    const withFiles = parseRemoteConfig({
      configText: JSON.stringify(HANDWRITTEN),
      fetchedFiles: { "/etc/ssl/fullchain.pem": "CERT_PEM", "/etc/ssl/privkey.pem": "KEY_PEM" },
    });
    expect(withFiles.inbounds[1]!.config.tlsCert).toBe("CERT_PEM");
    expect(withFiles.inbounds[1]!.config.tlsKey).toBe("KEY_PEM");
  });

  test("log level note surfaced", () => {
    expect(plan.notes.some((n) => n.includes("warn"))).toBe(true);
  });
});

describe("parseRemoteConfig — unsupported protocols sample", () => {
  const plan = parseRemoteConfig({ configText: JSON.stringify(WITH_UNSUPPORTED) });

  test("shadowsocks/trojan inbounds are red, never dropped silently", () => {
    const red = plan.unmapped.filter((u) => u.kind === "inbound");
    expect(red.map((r) => r.name)).toEqual(
      expect.arrayContaining([expect.stringContaining("shadowsocks"), expect.stringContaining("trojan")]),
    );
    expect(plan.unmapped.some((u) => u.kind === "outbound" && u.name.includes("shadowsocks"))).toBe(true);
    expect(plan.unmapped.some((u) => u.kind === "route")).toBe(true);
    expect(plan.unmapped.some((u) => u.kind === "dns")).toBe(true);
  });

  test("importable part still parsed", () => {
    expect(plan.inbounds).toHaveLength(2);
  });

  test("users only on unsupported inbounds are listed as orphans", () => {
    expect(plan.orphanUsers.map((u) => u.remoteName)).toContain("carol");
  });
});

// ---------- degenerate inputs -------------------------------------------------------

describe("parseRemoteConfig — edge cases", () => {
  test("invalid JSON throws with a readable message", () => {
    expect(() => parseRemoteConfig({ configText: "{oops" })).toThrow(/JSON/);
  });

  test("missing inbounds array throws", () => {
    expect(() => parseRemoteConfig({ configText: "{}" })).toThrow(/inbounds/);
  });

  test("vless without reality is red", () => {
    const cfg = {
      inbounds: [{ type: "vless", tag: "plain", listen_port: 1, users: [], tls: { enabled: false } }],
      outbounds: [],
    };
    const plan = parseRemoteConfig({ configText: JSON.stringify(cfg) });
    expect(plan.inbounds).toHaveLength(0);
    expect(plan.unmapped.some((u) => u.reason.includes("reality"))).toBe(true);
  });

  test("empty users inbound is importable with a bind suggestion", () => {
    const cfg = {
      inbounds: [
        {
          type: "vless",
          tag: "empty",
          listen_port: 2,
          tls: { enabled: true, reality: { enabled: true, private_key: kp.privateKey, short_id: [] } },
        },
      ],
      outbounds: [],
    };
    const plan = parseRemoteConfig({ configText: JSON.stringify(cfg) });
    expect(plan.inbounds[0]!.users).toHaveLength(0);
    expect(plan.inbounds[0]!.warnings.some((w) => w.includes("没有任何用户"))).toBe(true);
  });

  test("u_* remote name flagged as possible panel user", () => {
    const cfg = {
      inbounds: [
        {
          type: "vless",
          tag: "t",
          listen_port: 3,
          users: [{ name: "u_0f0e0d0c1111", uuid: "x" }],
          tls: { enabled: true, reality: { enabled: true, private_key: kp.privateKey } },
        },
      ],
      outbounds: [{ type: "direct" }],
    };
    const plan = parseRemoteConfig({ configText: JSON.stringify(cfg) });
    expect(plan.inbounds[0]!.users[0]!.possiblePanelUser).toBe(true);
  });
});

// ---------- types sanity ---------------------------------------------------------

describe("raw type compatibility", () => {
  test("RawInbound accepts renderConfig output shape", async () => {
    const { renderConfig } = await import("../src/singbox/render");
    const server = {
      id: "s",
      name: "s",
      type: "local" as const,
      publicHost: "127.0.0.1",
      host: null,
      port: null,
      username: null,
      notes: null,
      logLevel: "info",
      createdAt: "",
      updatedAt: "",
    };
    const rendered = renderConfig({
      server,
      inbounds: [
        {
          id: "i",
          serverId: "s",
          tag: "vless-reality",
          type: "vless",
          listen: "::",
          listenPort: 443,
          enabled: true,
          config: {
            serverName: "www.microsoft.com",
            realityPrivateKey: kp.privateKey,
            realityPublicKey: kp.publicKey,
            shortIds: ["ab"],
          },
          createdAt: "",
          updatedAt: "",
        },
      ],
      users: [],
      userInbound: [],
    });
    const parsed = JSON.parse(rendered.json) as { inbounds: RawInbound[] };
    expect(parsed.inbounds[0]!.type).toBe("vless");
    const plan = parseRemoteConfig({ configText: renderEdjson(parsed) });
    expect(plan.inbounds[0]!.config.realityPrivateKey).toBe(kp.privateKey);
  });
});

function renderEdjson(v: unknown): string {
  return JSON.stringify(v);
}

// keep detectManaged referenced for type completeness
void detectManaged;
