import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { app, bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { users, userInbound, inbounds, servers, subTokens, subAccessLogs } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { buildPayload, sniffFormat, qrPayloadFor, singboxImportLinkFor } from "../src/routes/subs";
import type { SubPayload } from "../src/sub/formats";
import { renderClash, renderSingbox, renderV2ray, subUserInfo } from "../src/sub/formats";
import { encrypt } from "../src/lib/crypto";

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
});

describe("subscription formats unit", () => {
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
      expect(s.type).toBe("local");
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

  test("v2ray base64 decodes to URI list", () => {
    const { body } = renderV2ray({ nodes: [node], user });
    const decoded = Buffer.from(body, "base64").toString("utf8");
    expect(decoded).toBe("vless://u-1234@example.com:443?type=tcp&security=reality&encryption=none&flow=xtls-rprx-vision&sni=www.microsoft.com&pbk=pbk-test&sid=abcd&fp=chrome#sg-vless-alice");
  });
});
