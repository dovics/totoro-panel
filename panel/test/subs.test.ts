import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { app, bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { users, userInbound, inbounds, servers, subTokens, subAccessLogs } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { buildPayload, sniffFormat, qrPayloadFor, singboxImportLinkFor, subUrlFor } from "../src/routes/subs";
import type { SubPayload } from "../src/sub/formats";
import { renderClash, renderSingbox, renderV2ray, subUserInfo, subBaseOrigin } from "../src/sub/formats";
import { resolveProfile } from "../src/sub/profile";
import { encrypt } from "../src/lib/crypto";
import { checkConfigFile } from "../src/singbox/apply";
import { singBoxBin } from "../src/singbox/binary";
import { realityKeypairLocal } from "../src/singbox/generate";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.TOTORO_MASTER_KEY = "test-sub-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-data";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";

// TOTORO_STATS_MODE=off keeps these tests from spawning the local sing-box.
// bun test runs every file in ONE process, so this must not leak into other
// test files (it once made remote-deploy's render assertions fail depending
// on file execution order). Save + restore around the whole file.
const savedStatsMode = process.env.TOTORO_STATS_MODE;
process.env.TOTORO_STATS_MODE = "off";
const restoreStatsMode = () => {
  process.env.TOTORO_STATS_MODE = savedStatsMode;
};
process.on("exit", restoreStatsMode);
afterAll(restoreStatsMode);

// config-shape tests can run without sing-box; the `sing-box check`
// integration test only runs when a binary is resolvable (CI downloads one).
const hasSingbox = (() => {
  try {
    singBoxBin();
    return true;
  } catch {
    return false;
  }
})();

// HYPE-114: TOTORO_PUBLIC_URL must not leak into other suites — every test
// that touches it restores the original value (bun test runs in ONE process).
const savedPublicUrl = process.env.TOTORO_PUBLIC_URL;
afterAll(() => {
  process.env.TOTORO_PUBLIC_URL = savedPublicUrl;
});

let cookie = "";

async function api(method: string, path: string, body?: unknown) {
  const res = await app.request(`http://localhost:5800${path}`, {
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

let vlessInboundId = "";
let userId = "";

beforeAll(async () => {
  resetDb();
  bootstrap();
  await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });

  // vless inbound (bypasses the sing-box keypair shellout by direct insert)
  const db = getDb();
  db.insert(inbounds)
    .values({
      id: "inb-vless-1",
      serverId: "local",
      tag: "sg-vless",
      type: "vless",
      listenPort: 18443,
      enabled: true,
      config: {
        realityPrivateKey: "k-private-test",
        realityPublicKey: "k-public-test",
        serverName: "www.microsoft.com",
        shortIds: ["abcdef12"],
      },
    })
    .run();
  vlessInboundId = "inb-vless-1";

  const ures = await api("POST", "/api/users", {
    username: "alice",
    inboundIds: [vlessInboundId],
    quotaBytes: 10 * 1024 ** 3,
    quotaReset: "monthly",
  });
  expect(ures.status).toBe(201);
  const user = (await ures.json()) as { id: string };
  userId = user.id;
});

describe("subscription token management", () => {
  test("issue token; list re-displays the URL from encrypted storage", async () => {
    const res = await api("POST", "/api/subs", { userId });
    expect(res.status).toBe(201);
    const { token, subUrl } = (await res.json()) as { token: { id: string }; subUrl: string };
    expect(subUrl).toContain("/sub/totoro_sub_");
    expect(token.id).toBeTruthy();

    // the list re-derives the same plaintext URL from token_enc (AES-GCM)
    const list = await api("GET", "/api/subs");
    const body = (await list.json()) as {
      tokens: Array<{ tokenTail: string; subUrl: string | null; tokenEnc?: string }>;
    };
    expect(body.tokens.length).toBe(1);
    expect(body.tokens[0].tokenTail.length).toBe(4);
    expect(body.tokens[0].subUrl).toBe(subUrl);
    // the raw ciphertext column must never leak through the API
    expect(body.tokens[0].tokenEnc).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("tokenEnc");

    // duplicate issue is rejected
    const dup = await api("POST", "/api/subs", { userId });
    expect(dup.status).toBe(409);
  });

  test("legacy hash-only row: subUrl null until rotated", async () => {
    const db = getDb();
    const [row] = db.select().from(subTokens).where(eq(subTokens.userId, userId)).all();
    db.update(subTokens).set({ tokenEnc: null }).where(eq(subTokens.id, row.id)).run();
    const list = await api("GET", "/api/subs");
    const body = (await list.json()) as { tokens: Array<{ id: string; subUrl: string | null }> };
    const legacy = body.tokens.find((t) => t.id === row.id);
    expect(legacy?.subUrl).toBeNull();
    // restore the encrypted plaintext for the rest of the suite
    const rot = await api("POST", `/api/subs/${row.id}/rotate`);
    expect(rot.status).toBe(200);
  });

  test("QR payload: singbox mode wraps the sub URL in an import link named after the user", async () => {
    const db = getDb();
    const [row] = db.select().from(subTokens).where(eq(subTokens.userId, userId)).all();
    const list = await api("GET", "/api/subs");
    const body = (await list.json()) as { tokens: Array<{ id: string; subUrl: string | null }> };
    const subUrl = body.tokens.find((t) => t.id === row.id)!.subUrl!;

    // the endpoint renders a PNG for both modes and they must differ
    const sing = await api("GET", `/api/subs/${row.id}/qr`);
    expect(sing.status).toBe(200);
    expect(sing.headers.get("content-type")).toBe("image/png");
    const raw = await api("GET", `/api/subs/${row.id}/qr?mode=url`);
    expect(raw.status).toBe(200);
    const singPng = new Uint8Array(await sing.arrayBuffer());
    const rawPng = new Uint8Array(await raw.arrayBuffer());
    expect(singPng.length).toBeGreaterThan(100);
    expect(rawPng.length).toBeGreaterThan(100);
    expect(Buffer.from(singPng).equals(Buffer.from(rawPng))).toBe(false);

    // the exact payloads the two codes carry
    expect(qrPayloadFor(subUrl, "singbox", "alice")).toBe(
      `sing-box://import-remote-profile?url=${encodeURIComponent(subUrl)}#alice`,
    );
    expect(qrPayloadFor(subUrl, "url", "alice")).toBe(subUrl);
  });

  test("singboxImportLinkFor escapes url and name", () => {
    const link = singboxImportLinkFor("http://h:5800/sub/totoro_sub_x?a=1", "张三 pc");
    expect(link).toBe(
      `sing-box://import-remote-profile?url=${encodeURIComponent("http://h:5800/sub/totoro_sub_x?a=1")}#${encodeURIComponent("张三 pc")}`,
    );
    // empty name falls back to a stable fragment
    expect(singboxImportLinkFor("http://h/sub/t", "")).toBe(
      "sing-box://import-remote-profile?url=http%3A%2F%2Fh%2Fsub%2Ft#sub",
    );
  });

  test("public endpoint serves clash yaml by default", async () => {
    const db = getDb();
    const [row] = db.select().from(subTokens).where(eq(subTokens.userId, userId)).all();
    expect(row).toBeTruthy();
    // the list already carries the current plaintext URL — no rotate needed
    const list = await api("GET", "/api/subs");
    const body = (await list.json()) as { tokens: Array<{ id: string; subUrl: string | null }> };
    const subUrl = body.tokens.find((t) => t.id === row.id)!.subUrl!;
    const path = subUrl.replace(/^https?:\/\/[^/]+/, "");

    const res = await app.request(`http://localhost:5800${path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/yaml");
    expect(res.headers.get("subscription-userinfo")).toContain("total=");
    const yaml = await res.text();
    expect(yaml).toContain("proxies:");
    expect(yaml).toContain("type: vless");
    expect(yaml).toContain("sg-vless-alice");
    expect(yaml).toContain("k-public-test");

    // access log recorded
    const logs = await api("GET", "/api/subs/access-logs");
    const logsBody = (await logs.json()) as { items: Array<{ outcome: string; username: string | null }> };
    expect(logsBody.items.length).toBeGreaterThan(0);
    expect(logsBody.items[0].outcome).toBe("ok");
  });

  test("three formats are all served", async () => {
    const db = getDb();
    const [row] = db.select().from(subTokens).where(eq(subTokens.userId, userId)).all();
    const list = await api("GET", "/api/subs");
    const body = (await list.json()) as { tokens: Array<{ id: string; subUrl: string | null }> };
    const subUrl = body.tokens.find((t) => t.id === row.id)!.subUrl!;
    const base = subUrl.split("?")[0].replace(/^https?:\/\/[^/]+/, "");

    const sb = await app.request(`http://localhost:5800${base}?target=singbox`);
    expect(sb.status).toBe(200);
    expect(sb.headers.get("content-type")).toContain("application/json");
    const sbJson = (await sb.json()) as { outbounds: Array<{ type: string; tag?: string }> };
    expect(sbJson.outbounds.some((o) => o.type === "vless")).toBe(true);

    const v2 = await app.request(`http://localhost:5800${base}?target=v2ray`);
    expect(v2.status).toBe(200);
    const b64 = await v2.text();
    const decoded = Buffer.from(b64, "base64").toString("utf8");
    expect(decoded).toMatch(/^vless:\/\//);
  });

  test("explicit target beats User-Agent sniffing", async () => {
    const db = getDb();
    const [row] = db.select().from(subTokens).where(eq(subTokens.userId, userId)).all();
    const list = await api("GET", "/api/subs");
    const body = (await list.json()) as { tokens: Array<{ id: string; subUrl: string | null }> };
    const base = body.tokens.find((t) => t.id === row.id)!.subUrl!.split("?")[0].replace(/^https?:\/\/[^/]+/, "");

    // sing-box UA but explicit clash target → YAML wins
    const res = await app.request(`http://localhost:5800${base}?target=clash`, {
      headers: { "user-agent": "SFI/1.2.3 (iPhone; sing-box 1.14.9)" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/yaml");
  });

  test("no target: format follows User-Agent (sing-box / v2ray / default clash)", async () => {
    const db = getDb();
    const [row] = db.select().from(subTokens).where(eq(subTokens.userId, userId)).all();
    const list = await api("GET", "/api/subs");
    const body = (await list.json()) as { tokens: Array<{ id: string; subUrl: string | null }> };
    const base = body.tokens.find((t) => t.id === row.id)!.subUrl!.split("?")[0].replace(/^https?:\/\/[^/]+/, "");

    // sing-box family (SFI = iOS sing-box client)
    const sfi = await app.request(`http://localhost:5800${base}`, {
      headers: { "user-agent": "SFI/1.10.1 (iPhone; iOS 18.0) sing-box/1.14.9" },
    });
    expect(sfi.status).toBe(200);
    expect(sfi.headers.get("content-type")).toContain("application/json");
    const sfiJson = (await sfi.json()) as { outbounds: Array<{ type: string }> };
    expect(sfiJson.outbounds.some((o) => o.type === "vless")).toBe(true);

    // v2ray family
    const v2 = await app.request(`http://localhost:5800${base}`, {
      headers: { "user-agent": "v2rayNG/1.9.16" },
    });
    expect(v2.status).toBe(200);
    const decoded = Buffer.from(await v2.text(), "base64").toString("utf8");
    expect(decoded).toMatch(/^vless:\/\//);

    // clash meta / unknown clients keep the legacy YAML behavior
    for (const ua of ["clash.meta/1.19.0", "ClashforWindows/0.20.39", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"] ) {
      const res = await app.request(`http://localhost:5800${base}`, {
        headers: { "user-agent": ua },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/yaml");
    }
  });

  test("sniffFormat unit coverage", () => {
    expect(sniffFormat("SFI/1.10.1 (iPhone; iOS 18.0) sing-box/1.14.9")).toBe("singbox");
    expect(sniffFormat("SFA/1.14.9 (Android arm64)")).toBe("singbox");
    expect(sniffFormat("SFM/1.2 (Macintosh)")).toBe("singbox");
    expect(sniffFormat("Karing/1.0; sing-box core")).toBe("singbox");
    expect(sniffFormat("Hiddify-Next/2.0")).toBe("singbox");
    expect(sniffFormat("v2rayNG/1.9.16")).toBe("v2ray");
    expect(sniffFormat("Shadowrocket/2.2.45 (iPhone)")).toBe("v2ray");
    expect(sniffFormat("Streisand/1.0")).toBe("v2ray");
    expect(sniffFormat("clash.meta/1.19.0")).toBe("clash");
    expect(sniffFormat("Clash Verge/2.0")).toBe("clash");
    expect(sniffFormat("Mozilla/5.0")).toBe("clash");
    expect(sniffFormat("")).toBe("clash");
  });

  test("duplicate node tags get numeric suffixes (same inbound tag on two servers)", () => {
    const mkInb = (id: string, serverId: string, tag: string) => ({
      id,
      serverId,
      tag,
      type: "vless" as const,
      listen: "::",
      listenPort: 443,
      enabled: true,
      config: { realityPublicKey: "pk", serverName: "sni", shortIds: ["sid"] },
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    } as const);
    const mkNode = (inbound: ReturnType<typeof mkInb>) => ({
      inbound,
      credential: { uuid: "u-1" },
      host: "h",
      username: "dovics",
    });
    // same tag on two different servers — exactly the vless-reality case
    const payload = {
      nodes: [mkNode(mkInb("a", "local", "vless-reality")), mkNode(mkInb("b", "srv2", "vless-reality"))],
      user: { username: "dovics" },
    } as unknown as SubPayload;

    // sing-box: outbound tags must be unique (client 400s otherwise)
    const sb = JSON.parse(renderSingbox(payload).body) as { outbounds: Array<{ tag?: string }> };
    const sbTags = sb.outbounds.map((o) => o.tag).filter((t): t is string => !!t);
    expect(new Set(sbTags).size).toBe(sbTags.length);
    expect(sbTags).toContain("vless-reality-dovics");
    expect(sbTags).toContain("vless-reality-dovics-2");

    // clash + v2ray use the same names for consistency
    const clash = renderClash(payload).body;
    expect(clash).toContain("vless-reality-dovics");
    expect(clash).toContain("vless-reality-dovics-2");
    const v2 = Buffer.from(renderV2ray(payload).body, "base64").toString("utf8");
    expect(v2).toContain("vless-reality-dovics-2");
  });

  test("disabled user → empty node list; disabled inbound disappears", async () => {
    const db = getDb();
    // disable user
    await api("PATCH", `/api/users/${userId}`, { enabled: false });
    const payload = buildPayload(db.select().from(users).where(eq(users.id, userId)).all()[0]);
    expect(payload.nodes.length).toBe(0);
    const emptyClash = renderClash(payload);
    expect(emptyClash.body).not.toContain("type: vless");
    const emptyV2 = renderV2ray(payload);
    expect(Buffer.from(emptyV2.body, "base64").toString("utf8")).toBe("");

    // re-enable user, disable inbound instead
    await api("PATCH", `/api/users/${userId}`, { enabled: true });
    db.update(inbounds).set({ enabled: false }).where(eq(inbounds.id, vlessInboundId)).run();
    const payload2 = buildPayload(db.select().from(users).where(eq(users.id, userId)).all()[0]);
    expect(payload2.nodes.length).toBe(0);
    db.update(inbounds).set({ enabled: true }).where(eq(inbounds.id, vlessInboundId)).run();
  });

  test("invalid tokens → 404 + access log", async () => {
    const bad = await app.request("http://localhost:5800/sub/totoro_sub_doesnotexist123456");
    expect(bad.status).toBe(404);
    // path traversal is normalized away by the URL layer and never reaches
    // the route — it must not 500 or leak anything
    const traversal = await app.request("http://localhost:5800/sub/totoro_sub_%2E%2E%2Fetc");
    expect([404]).toContain(traversal.status);
  });

  test("expired user → empty node list", async () => {
    const db = getDb();
    const past = new Date(Date.now() - 86_400_000).toISOString();
    await api("PATCH", `/api/users/${userId}`, { expiresAt: past });
    const payload = buildPayload(db.select().from(users).where(eq(users.id, userId)).all()[0]);
    expect(payload.nodes.length).toBe(0);
    await api("PATCH", `/api/users/${userId}`, { expiresAt: null });
  });

  test("userinfo header reflects quota + expiry", () => {
    const info = subUserInfo({ username: "x", usedBytes: 1000, quotaBytes: 2000, expiresAt: "2030-01-01T00:00:00Z" });
    expect(info.total).toBe(2000);
    expect(info.upload + info.download).toBe(1000);
    expect(info.expire).toBe(Math.floor(new Date("2030-01-01T00:00:00Z").getTime() / 1000));
  });

  test("revoke token → endpoint 404s", async () => {
    const db = getDb();
    const [row] = db.select().from(subTokens).where(eq(subTokens.userId, userId)).all();
    const list = await api("GET", "/api/subs");
    const body = (await list.json()) as { tokens: Array<{ id: string; subUrl: string | null }> };
    const subUrl = body.tokens.find((t) => t.id === row.id)!.subUrl!;
    const path = subUrl.replace(/^https?:\/\/[^/]+/, "");
    const del = await api("DELETE", `/api/subs/${row.id}`);
    expect(del.status).toBe(200);
    const res = await app.request(`http://localhost:5800${path}`);
    expect(res.status).toBe(404);
  });

  test("subscription endpoints require panel auth", async () => {
    const saved = cookie;
    cookie = "";
    const res = await app.request("http://localhost:5800/api/subs");
    expect(res.status).toBe(401);
    cookie = saved;
  });

  // HYPE-114: X-Forwarded-Proto flows through the real endpoints — the
  // scenario is OPERATIONS.md's tailscale-serve / nginx TLS reverse proxy:
  // the panel speaks plain HTTP but must hand out https subscription links.
  test("issue + list honor X-Forwarded-Proto https behind a TLS proxy", async () => {
    const saved = cookie;
    // isolated user so this test owns its token row
    const created = await api("POST", "/api/users", { username: "hype114" });
    expect(created.status).toBe(201);
    const { id: u114 } = (await created.json()) as { id: string };
    cookie = saved;

    const issue = await app.request("http://localhost:5800/api/subs", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, "x-forwarded-proto": "https" },
      body: JSON.stringify({ userId: u114 }),
    });
    expect(issue.status).toBe(201);
    const { subUrl, token } = (await issue.json()) as { subUrl: string; token: { id: string } };
    expect(subUrl.startsWith("https://localhost:5800/sub/totoro_sub_")).toBe(true);

    // list re-derivation uses the same protocol signal
    const list = await app.request("http://localhost:5800/api/subs", {
      headers: { cookie, "x-forwarded-proto": "https" },
    });
    const body = (await list.json()) as { tokens: Array<{ id: string; subUrl: string | null }> };
    expect(body.tokens.find((t) => t.id === token.id)?.subUrl).toBe(subUrl);

    // without the header the same endpoint stays legacy http
    const plain = await api("GET", "/api/subs");
    const body2 = (await plain.json()) as { tokens: Array<{ id: string; subUrl: string | null }> };
    expect(body2.tokens.find((t) => t.id === token.id)?.subUrl?.startsWith("http://localhost:5800/sub/")).toBe(true);

    await api("DELETE", `/api/subs/${token.id}`);
  });
});

describe("subscription formats unit", () => {
  // HYPE-114: subscription link protocol resolution
  describe("subBaseOrigin protocol", () => {
    test("TOTORO_PUBLIC_URL scheme is preserved verbatim (https and http)", () => {
      process.env.TOTORO_PUBLIC_URL = "https://sub.example.com";
      expect(subBaseOrigin("localhost:5800")).toBe("https://sub.example.com");
      process.env.TOTORO_PUBLIC_URL = "http://10.0.0.5:5800";
      expect(subBaseOrigin("localhost:5800")).toBe("http://10.0.0.5:5800");
      // trailing slashes are trimmed, scheme kept
      process.env.TOTORO_PUBLIC_URL = "https://sub.example.com/";
      expect(subBaseOrigin("localhost:5800")).toBe("https://sub.example.com");
      // scheme-less value keeps the legacy default (http)
      process.env.TOTORO_PUBLIC_URL = "sub.example.com";
      expect(subBaseOrigin("localhost:5800")).toBe("http://sub.example.com");
      // X-Forwarded-Proto never overrides an explicit TOTORO_PUBLIC_URL
      process.env.TOTORO_PUBLIC_URL = "http://sub.example.com";
      expect(subBaseOrigin("h", "https")).toBe("http://sub.example.com");
    });

    test("no TOTORO_PUBLIC_URL: X-Forwarded-Proto https yields https links", () => {
      delete process.env.TOTORO_PUBLIC_URL;
      expect(subBaseOrigin("panel.lan:5800", "https")).toBe("https://panel.lan:5800");
      // proxy chains forward comma lists — first entry wins
      expect(subBaseOrigin("panel.lan:5800", "https, http")).toBe("https://panel.lan:5800");
      // case-insensitive
      expect(subBaseOrigin("panel.lan:5800", "HTTPS")).toBe("https://panel.lan:5800");
    });

    test("no TOTORO_PUBLIC_URL and no https signal: legacy http behavior", () => {
      delete process.env.TOTORO_PUBLIC_URL;
      expect(subBaseOrigin("panel.lan:5800", "http")).toBe("http://panel.lan:5800");
      expect(subBaseOrigin("panel.lan:5800", null)).toBe("http://panel.lan:5800");
      expect(subBaseOrigin(undefined)).toBe("http://127.0.0.1:5800");
      // garbage proto values fall back to http, never throw
      expect(subBaseOrigin("h", "ftp")).toBe("http://h");
    });

    test("subUrlFor joins the origin verbatim", () => {
      expect(subUrlFor("https://sub.example.com", "totoro_sub_x")).toBe("https://sub.example.com/sub/totoro_sub_x");
      expect(subUrlFor("http://h", "totoro_sub_x", "clash")).toBe("http://h/sub/totoro_sub_x?target=clash");
    });
  });

  const inbound = {
    id: "i1",
    serverId: "local",
    tag: "sg-vless",
    type: "vless",
    listen: "::",
    listenPort: 443,
    enabled: true,
    config: { realityPublicKey: "pbk-test", serverName: "www.microsoft.com", shortIds: ["abcd"] },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  } as const;
  const node = { inbound, credential: { uuid: "u-1234" }, host: "example.com", username: "alice" };
  const user = { username: "alice", usedBytes: 123, quotaBytes: 456, expiresAt: null };

  test("clash yaml is well-formed enough to parse", () => {
    const { body } = renderClash({ nodes: [node], user });
    // minimal YAML sanity: proxies list + reality keys
    expect(body).toContain("- name: sg-vless-alice");
    expect(body).toContain("public-key: pbk-test");
    expect(body).toContain("short-id: abcd");
  });

  test("singbox json parses and has selector", () => {
    const { body } = renderSingbox({ nodes: [node], user });
    const parsed = JSON.parse(body);
    const types = parsed.outbounds.map((o: { type: string }) => o.type);
    expect(types).toContain("selector");
    expect(types).toContain("urltest");
    expect(types).toContain("vless");
  });

  test("singbox config is 1.14-compatible: no legacy dns/geosite keys", () => {
    const { body } = renderSingbox({ nodes: [node], user });
    const parsed = JSON.parse(body);
    // legacy DNS server format (address) was removed in sing-box 1.14
    for (const s of parsed.dns.servers) {
      expect(s.address).toBeUndefined();
      expect(["local", "https"]).toContain(s.type);
    }
    // legacy geosite route matcher (db removed in 1.12) becomes a rule_set ref
    const ruleSets = parsed.route.rule_set.map((rs: { tag: string }) => rs.tag);
    expect(ruleSets).toContain("geosite-cn");
    const geositeRule = parsed.route.rules.find((r: Record<string, unknown>) => "geosite" in r);
    expect(geositeRule).toBeUndefined();
    const cnRule = parsed.route.rules.find(
      (r: { rule_set?: string[] }) => Array.isArray(r.rule_set) && r.rule_set.includes("geosite-cn"),
    );
    expect(cnRule.outbound).toBe("direct");
    // rule_set urls point at the sing-geosite rule-set branch (.srs binary)
    const cnSet = parsed.route.rule_set.find((rs: { tag: string }) => rs.tag === "geosite-cn");
    expect(cnSet.url).toBe("https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-cn.srs");
  });

  test("singbox DNS: proxied domains resolve via remote DoH over PROXY, cn stays local", () => {
    const { body } = renderSingbox({ nodes: [node], user });
    const parsed = JSON.parse(body);
    // remote encrypted DNS must use the PROXY outbound and an IP-literal
    // server so bootstrapping never falls back to the poisoned local DNS.
    const remote = parsed.dns.servers.find((s: { tag: string }) => s.tag === "remote");
    expect(remote).toMatchObject({
      type: "https",
      server: "1.1.1.1",
      server_port: 443,
      path: "/dns-query",
      detour: "PROXY",
      tls: { enabled: true, server_name: "cloudflare-dns.com" },
    });
    // default resolution for everything not matched (www.gstatic.com, chatgpt.com…) goes remote
    expect(parsed.dns.final).toBe("remote");
    // geosite-cn (direct) resolves through the local resolver
    expect(parsed.dns.rules).toContainEqual({
      rule_set: ["geosite-cn"],
      action: "route",
      server: "local",
    });
    // bootstrap / rule-set / proxy-server hostnames use local, never the remote DoH
    expect(parsed.route.default_domain_resolver).toBe("local");
    // remote rule-sets still download through PROXY (no circular remote DoH bootstrap)
    const cnSet = parsed.route.rule_set.find((rs: { tag: string }) => rs.tag === "geosite-cn");
    expect(cnSet.download_detour).toBe("PROXY");
  });

  test("singbox DNS rules mirror custom profile domain rules", () => {
    const profile = resolveProfile({
      id: "p-dns",
      name: "dns 测试",
      routeRules: [
        { match: "geosite", value: "cn", outbound: "direct" },
        { match: "domain_suffix", value: ".internal", outbound: "direct" },
        { match: "domain_keyword", value: "google", outbound: "PROXY" },
        { match: "ip_cidr", value: "10.0.0.0/8", outbound: "direct" },
      ],
      finalOutbound: "PROXY",
      options: {},
    });
    const { body } = renderSingbox({ nodes: [node], user }, { profile });
    const parsed = JSON.parse(body);
    expect(parsed.dns.rules).toEqual([
      { rule_set: ["geosite-cn"], action: "route", server: "local" },
      { domain_suffix: ".internal", action: "route", server: "local" },
      { domain_keyword: "google", action: "route", server: "remote" },
    ]);
    expect(parsed.dns.final).toBe("remote");

    // direct-all profiles must not leak DNS to the proxy: final falls back to local
    const directAll = resolveProfile({
      id: "p-direct",
      name: "全局直连",
      routeRules: [],
      finalOutbound: "direct",
      options: {},
    });
    const directParsed = JSON.parse(renderSingbox({ nodes: [node], user }, { profile: directAll }).body);
    expect(directParsed.dns.final).toBe("local");
  });

  test("singbox DNS: empty node list degrades to a valid direct-only config", () => {
    const { body } = renderSingbox({ nodes: [], user });
    const parsed = JSON.parse(body);
    expect(parsed.outbounds).toEqual([{ type: "direct", tag: "direct" }]);
    expect(parsed.route.final).toBe("direct");
    expect(parsed.route.rule_set).toEqual([]);
    // no PROXY outbound exists → no PROXY-detoured DNS server or rule may remain
    expect(parsed.dns).toEqual({
      servers: [{ tag: "local", type: "local" }],
      rules: [],
      final: "local",
    });
    expect(parsed.route.default_domain_resolver).toBe("local");
  });

  test("singbox config passes sing-box check (when a binary is available)", async () => {
    if (!hasSingbox) return;
    const kp = realityKeypairLocal();
    const realNode = {
      inbound: {
        ...inbound,
        config: { realityPublicKey: kp.publicKey, serverName: "www.microsoft.com", shortIds: ["abcd"] },
      },
      credential: { uuid: "b831381d-6324-4d53-ad4f-8cda48b30811" },
      host: "example.com",
      username: "alice",
    };
    const profile = resolveProfile({
      id: "p-check",
      name: "check",
      routeRules: [
        { match: "geosite", value: "cn", outbound: "direct" },
        { match: "domain_suffix", value: ".internal", outbound: "direct" },
      ],
      finalOutbound: "PROXY",
      options: { blockAds: true },
    });
    const dir = mkdtempSync(path.join(os.tmpdir(), "totoro-sb-sub-"));
    try {
      for (const [name, cfg] of [
        ["full", renderSingbox({ nodes: [realNode], user }, { profile }).body],
        ["empty", renderSingbox({ nodes: [], user }).body],
      ] as const) {
        const file = path.join(dir, `${name}.json`);
        writeFileSync(file, cfg);
        const check = await checkConfigFile(file);
        expect(check.error ?? "").toBe("");
        expect(check.ok).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v2ray base64 decodes to URI list", () => {
    const { body } = renderV2ray({ nodes: [node], user });
    const decoded = Buffer.from(body, "base64").toString("utf8");
    expect(decoded).toBe("vless://u-1234@example.com:443?type=tcp&security=reality&encryption=none&flow=xtls-rprx-vision&sni=www.microsoft.com&pbk=pbk-test&sid=abcd&fp=chrome#sg-vless-alice");
  });
});
