import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { renderConfig, isExpired, userTag } from "../src/singbox/render";
import { vlessShareLink, hysteria2ShareLink } from "../src/singbox/share";
import { encrypt, decrypt, maskSecret } from "../src/lib/crypto";
import type { Inbound, User, UserInboundRow, Server } from "../src/db/schema";

process.env.TOTORO_MASTER_KEY = "test-master-key";

const server: Server = {
  id: "srv1",
  name: "test",
  type: "local",
  publicHost: "203.0.113.7",
  host: null,
  port: null,
  username: null,
  notes: null,
  createdAt: "",
  updatedAt: "",
};

function mkInbound(partial: Partial<Inbound>): Inbound {
  return {
    id: "in1",
    serverId: "srv1",
    tag: "vless-in",
    type: "vless",
    listen: "::",
    listenPort: 443,
    enabled: true,
    config: {},
    createdAt: "",
    updatedAt: "",
    ...partial,
  };
}

const user: User = {
  id: "0f0e0d0c-1111-2222-3333-444455556666",
  username: "alice",
  note: null,
  enabled: true,
  quotaBytes: 0,
  quotaReset: "none",
  expiresAt: null,
  createdAt: "",
  updatedAt: "",
};

const link: UserInboundRow = {
  id: "lk1",
  userId: user.id,
  inboundId: "in1",
  credential: encrypt(JSON.stringify({ uuid: "b831381d-6324-4d53-ad4f-8cda48b30811" })),
  createdAt: "",
};

describe("renderConfig", () => {
  test("renders vless reality inbound with user", () => {
    const inbound = mkInbound({
      config: {
        serverName: "www.microsoft.com",
        realityPrivateKey: "PK1",
        realityPublicKey: "PUB1",
        shortIds: ["abcd1234"],
      } as any,
    });
    const { json, warnings } = renderConfig({
      server,
      inbounds: [inbound],
      users: [user],
      userInbound: [link],
      v2rayApiPort: 10085,
    });
    expect(warnings).toEqual([]);
    const parsed = JSON.parse(json);
    expect(parsed.inbounds).toHaveLength(1);
    const inb = parsed.inbounds[0];
    expect(inb.type).toBe("vless");
    expect(inb.users[0].uuid).toBe("b831381d-6324-4d53-ad4f-8cda48b30811");
    expect(inb.users[0].flow).toBe("xtls-rprx-vision");
    expect(inb.tls.server_name).toBe("www.microsoft.com");
    expect(inb.tls.reality.private_key).toBe("PK1");
    expect(inb.tls.reality.handshake.server).toBe("www.microsoft.com");
    expect(inb.tls.reality.short_id).toEqual(["abcd1234"]);
    // experimental APIs bound to loopback
    expect(parsed.experimental.clash_api.external_controller).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(parsed.experimental.v2ray_api.listen).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(parsed.experimental.v2ray_api.stats.users).toEqual([userTag(user)]);
  });

  test("excludes disabled users", () => {
    const inbound = mkInbound({
      config: { serverName: "x.com", realityPrivateKey: "PK1", shortIds: [] } as any,
    });
    const disabled: User = { ...user, enabled: false };
    const { json } = renderConfig({
      server,
      inbounds: [inbound],
      users: [disabled],
      userInbound: [{ ...link, userId: disabled.id }],
      v2rayApiPort: 10085,
    });
    const parsed = JSON.parse(json);
    expect(parsed.inbounds[0].users).toHaveLength(0);
    expect(parsed.experimental.v2ray_api.stats.users).toHaveLength(0);
  });
  test("excludes expired users", () => {
    const inbound = mkInbound({
      config: { serverName: "x.com", realityPrivateKey: "PK1", shortIds: [] } as any,
    });
    const expired: User = { ...user, expiresAt: "2020-01-01T00:00:00Z" };
    expect(isExpired(expired)).toBe(true);
    const { json } = renderConfig({
      server,
      inbounds: [inbound],
      users: [expired],
      userInbound: [{ ...link, userId: expired.id }],
    });
    expect(JSON.parse(json).inbounds[0].users).toHaveLength(0);
  });

  test("skips vless inbound without private key and reports warning", () => {
    const inbound = mkInbound({ config: { serverName: "x.com" } as any });
    const { json, warnings } = renderConfig({
      server,
      inbounds: [inbound],
      users: [user],
      userInbound: [link],
    });
    expect(JSON.parse(json).inbounds).toHaveLength(0);
    expect(warnings.length).toBe(1);
  });

  test("renders hysteria2 inbound", () => {
    const inbound = mkInbound({
      id: "in2",
      tag: "hy2-in",
      type: "hysteria2",
      listenPort: 8443,
      config: {
        masquerade: "https://www.bing.com",
        obfsPassword: "obfspass",
        tlsCert: "-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----",
        tlsKey: "-----BEGIN PRIVATE KEY-----\nX\n-----END PRIVATE KEY-----",
      } as any,
    });
    const hyLink: UserInboundRow = {
      ...link,
      inboundId: "in2",
      credential: encrypt(JSON.stringify({ password: "hypass" })),
    };
    const { json, warnings } = renderConfig({
      server,
      inbounds: [inbound],
      users: [user],
      userInbound: [hyLink],
    });
    expect(warnings).toEqual([]);
    const inb = JSON.parse(json).inbounds[0];
    expect(inb.type).toBe("hysteria2");
    expect(inb.users[0].password).toBe("hypass");
    expect(inb.obfs.password).toBe("obfspass");
    expect(inb.masquerade).toBe("https://www.bing.com");
    expect(inb.tls.certificate).toContain("BEGIN CERTIFICATE");
  });

  test("hysteria2 without tls material is skipped with a warning", () => {
    const inbound = mkInbound({
      id: "in3",
      tag: "hy2-bad",
      type: "hysteria2",
      listenPort: 8444,
      config: { masquerade: "https://www.bing.com", obfsPassword: "obfspass" } as any,
    });
    const { json, warnings } = renderConfig({
      server,
      inbounds: [inbound],
      users: [user],
      userInbound: [],
    });
    expect(JSON.parse(json).inbounds).toHaveLength(0);
    expect(warnings[0]).toContain("TLS 证书");
  });
});

describe("share links", () => {
  const inbound = mkInbound({
    config: {
      serverName: "www.microsoft.com",
      realityPublicKey: "PUB1",
      shortIds: ["abcd1234"],
    } as any,
  });

  test("vless link carries uuid, pbk, sid, sni and flow", () => {
    const url = vlessShareLink({
      inbound,
      user,
      host: "203.0.113.7",
      uuid: "b831381d-6324-4d53-ad4f-8cda48b30811",
    });
    expect(url.startsWith("vless://b831381d-6324-4d53-ad4f-8cda48b30811@203.0.113.7:443?")).toBe(true);
    expect(url).toContain("flow=xtls-rprx-vision");
    expect(url).toContain("security=reality");
    expect(url).toContain("pbk=PUB1");
    expect(url).toContain("sid=abcd1234");
    expect(url).toContain("sni=www.microsoft.com");
  });

  test("hysteria2 link carries password, sni and obfs", () => {
    const hy2 = mkInbound({
      id: "in2",
      tag: "hy2",
      type: "hysteria2",
      listenPort: 8443,
      config: { masquerade: "www.bing.com", obfsPassword: "obfspass" } as any,
    });
    const url = hysteria2ShareLink({ inbound: hy2, user, host: "203.0.113.7", password: "hypass" });
    expect(url.startsWith("hysteria2://hypass@203.0.113.7:8443/?")).toBe(true);
    expect(url).toContain("sni=www.bing.com");
    expect(url).toContain("obfs=salamander");
    expect(url).toContain("obfs-password=obfspass");
  });
});

describe("crypto", () => {
  test("encrypt/decrypt roundtrip", () => {
    const secret = JSON.stringify({ uuid: "abc", password: "p@ss w0rd" });
    const enc = encrypt(secret);
    expect(enc.startsWith("v1:")).toBe(true);
    expect(enc).not.toContain("abc");
    expect(decrypt(enc)).toBe(secret);
  });

  test("maskSecret never reveals middle", () => {
    const masked = maskSecret("b831381d-6324-4d53-ad4f-8cda48b30811");
    expect(masked.startsWith("b83***")).toBe(true);
    expect(masked).not.toContain("6324");
  });
});
