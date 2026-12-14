import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { app, bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { subProfiles, subTokens, auditLogs } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { renderClash, renderSingbox } from "../src/sub/formats";
import { resolveProfile } from "../src/sub/profile";
import { profileForToken } from "../src/routes/subs";

process.env.TOTORO_MASTER_KEY = "test-sub-profile-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-data";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";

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

beforeAll(async () => {
  resetDb();
  bootstrap();
  await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
});

describe("sub profiles: bootstrap default", () => {
  test("built-in default profile exists after bootstrap and is default", async () => {
    const res = await api("GET", "/api/sub-profiles");
    expect(res.status).toBe(200);
    const { profiles } = (await res.json()) as { profiles: Array<{ id: string; isDefault: boolean; builtin: boolean; routeRules: unknown[] }> };
    const def = profiles.find((p) => p.id === "profile-default");
    expect(def).toBeTruthy();
    expect(def!.isDefault).toBe(true);
    expect(def!.builtin).toBe(true);
    // mirrors the legacy hard-coded template: geosite-cn → direct
    expect(def!.routeRules).toEqual([{ match: "geosite", value: "cn", outbound: "direct" }]);
  });

  test("render with default profile is field-identical to the legacy template", () => {
    const db = getDb();
    const [def] = db.select().from(subProfiles).where(eq(subProfiles.id, "profile-default")).all();
    const profile = resolveProfile(def);
    const inbound = {
      id: "i1",
      serverId: "local",
      tag: "sg-vless",
      type: "vless",
      listen: "::",
      listenPort: 443,
      enabled: true,
      config: { realityPublicKey: "pbk", serverName: "www.microsoft.com", shortIds: ["abcd"] },
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    } as const;
    const payload = {
      nodes: [{ inbound, credential: { uuid: "u-1" }, host: "h", username: "a" }],
      user: { username: "a", usedBytes: 0, quotaBytes: 0, expiresAt: null },
    };

    const legacy = renderSingbox(payload); // no profile → builtin fallback
    const viaProfile = renderSingbox(payload, { profile });
    expect(JSON.parse(legacy.body)).toEqual(JSON.parse(viaProfile.body));
    expect(JSON.parse(viaProfile.body).route.rules).toEqual([
      { ip_is_private: true, outbound: "direct" },
      { rule_set: ["geosite-cn"], outbound: "direct" },
    ]);
    expect(JSON.parse(viaProfile.body).route.rule_set).toEqual([
      {
        type: "remote",
        tag: "geosite-cn",
        format: "binary",
        url: "https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-cn.srs",
        download_detour: "PROXY",
      },
    ]);
    expect(JSON.parse(viaProfile.body).route.final).toBe("PROXY");

    const clashLegacy = renderClash(payload);
    const clashProfile = renderClash(payload, { profile });
    // The rendered body embeds `# updated: <now>`; strip that volatile
    // header before comparing so the assertion doesn't flake when the
    // clock ticks between the two renders (seen ~1 in 10 runs).
    const stripStamp = (body: string) =>
      body
        .split("\n")
        .filter((l) => !l.startsWith("# updated:"))
        .join("\n");
    expect(stripStamp(clashProfile.body)).toBe(stripStamp(clashLegacy.body));
  });
});

describe("sub profiles: CRUD API", () => {
  test("unauthenticated requests are rejected", async () => {
    const saved = cookie;
    cookie = "";
    const res = await app.request("http://localhost:5800/api/sub-profiles");
    expect(res.status).toBe(401);
    const del = await app.request("http://localhost:5800/api/sub-profiles/profile-default", { method: "DELETE" });
    expect(del.status).toBe(401);
    cookie = saved;
  });

  test("create → list → patch → audit trail", async () => {
    const created = await api("POST", "/api/sub-profiles", {
      name: "测试档案",
      routeRules: [
        { match: "domain_suffix", value: ".cn", outbound: "direct" },
        { match: "ip_cidr", value: "10.0.0.0/8", outbound: "direct" },
        { match: "domain_keyword", value: "google", outbound: "PROXY" },
      ],
      finalOutbound: "PROXY",
      options: { blockAds: false, clashApi: true },
    });
    expect(created.status).toBe(201);
    const { profile } = (await created.json()) as { profile: { id: string; name: string; finalOutbound: string } };
    expect(profile.name).toBe("测试档案");
    expect(profile.finalOutbound).toBe("PROXY");

    const patched = await api("PATCH", `/api/sub-profiles/${profile.id}`, {
      name: "测试档案2",
      finalOutbound: "direct",
    });
    expect(patched.status).toBe(200);
    const body = (await patched.json()) as { profile: { name: string; finalOutbound: string } };
    expect(body.profile.name).toBe("测试档案2");
    expect(body.profile.finalOutbound).toBe("direct");

    const audit = await api("GET", "/api/audit?limit=50");
    const { items } = (await audit.json()) as { items: Array<{ action: string }> };
    expect(items.some((a) => a.action === "sub-profile.create")).toBe(true);
    expect(items.some((a) => a.action === "sub-profile.update")).toBe(true);
  });

  test("invalid rule combos are rejected with 400", async () => {
    const bad = await api("POST", "/api/sub-profiles", {
      name: "坏规则",
      routeRules: [{ match: "ip_cidr", value: "not-a-cidr", outbound: "direct" }],
      finalOutbound: "PROXY",
    });
    expect(bad.status).toBe(400);

    const badMatch = await api("POST", "/api/sub-profiles", {
      name: "坏匹配",
      routeRules: [{ match: "regex", value: "x", outbound: "direct" }],
      finalOutbound: "PROXY",
    });
    expect(badMatch.status).toBe(400);

    const badOutbound = await api("POST", "/api/sub-profiles", {
      name: "坏出站",
      routeRules: [{ match: "geosite", value: "cn", outbound: "telegram" }],
      finalOutbound: "PROXY",
    });
    expect(badOutbound.status).toBe(400);
  });

  test("builtin default cannot be deleted; reset restores factory rules", async () => {
    const edit = await api("PATCH", "/api/sub-profiles/profile-default", {
      name: "改名后的默认",
      routeRules: [{ match: "domain_suffix", value: ".example", outbound: "block" }],
      finalOutbound: "block",
    });
    expect(edit.status).toBe(200);

    const del = await api("DELETE", "/api/sub-profiles/profile-default");
    expect(del.status).toBe(400);

    const reset = await api("POST", "/api/sub-profiles/profile-default/reset");
    expect(reset.status).toBe(200);
    const body = (await reset.json()) as { profile: { routeRules: unknown[]; finalOutbound: string; name: string } };
    expect(body.profile.routeRules).toEqual([{ match: "geosite", value: "cn", outbound: "direct" }]);
    expect(body.profile.finalOutbound).toBe("PROXY");
  });

  test("custom profile can be deleted; default profile protected", async () => {
    const created = await api("POST", "/api/sub-profiles", {
      name: "待删除",
      routeRules: [],
      finalOutbound: "PROXY",
    });
    const { profile } = (await created.json()) as { profile: { id: string } };
    const del = await api("DELETE", `/api/sub-profiles/${profile.id}`);
    expect(del.status).toBe(200);

    // make it default → delete must fail
    const created2 = await api("POST", "/api/sub-profiles", {
      name: "默认候选",
      routeRules: [],
      finalOutbound: "PROXY",
      isDefault: true,
    });
    const { profile: p2 } = (await created2.json()) as { profile: { id: string } };
    const db = getDb();
    const [def] = db.select().from(subProfiles).where(eq(subProfiles.id, "profile-default")).all();
    expect(def!.isDefault).toBe(false); // invariant: exactly one default
    const del2 = await api("DELETE", `/api/sub-profiles/${p2.id}`);
    expect(del2.status).toBe(400);
    // restore default to profile-default for later suites
    await api("PATCH", "/api/sub-profiles/profile-default", { isDefault: true });
  });
});

describe("sub profiles: render integration", () => {
  const inbound = {
    id: "i2",
    serverId: "local",
    tag: "sg-vless",
    type: "vless",
    listen: "::",
    listenPort: 443,
    enabled: true,
    config: { realityPublicKey: "pbk", serverName: "www.microsoft.com", shortIds: ["abcd"] },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  } as const;
  const payload = {
    nodes: [{ inbound, credential: { uuid: "u-1" }, host: "h", username: "a" }],
    user: { username: "a", usedBytes: 0, quotaBytes: 0, expiresAt: null },
  };

  test("custom rules appear in order in sing-box route.rules", async () => {
    const created = await api("POST", "/api/sub-profiles", {
      name: "顺序档案",
      routeRules: [
        { match: "domain_suffix", value: ".internal", outbound: "direct" },
        { match: "geosite", value: "cn", outbound: "direct" },
        { match: "ip_cidr", value: "10.0.0.0/8", outbound: "PROXY" },
      ],
      finalOutbound: "PROXY",
    });
    const { profile } = (await created.json()) as { profile: { id: string } };
    const db = getDb();
    const [row] = db.select().from(subProfiles).where(eq(subProfiles.id, profile.id)).all();
    const { body } = renderSingbox(payload, { profile: resolveProfile(row) });
    const parsed = JSON.parse(body);
    expect(parsed.route.rules).toEqual([
      { ip_is_private: true, outbound: "direct" },
      { domain_suffix: ".internal", outbound: "direct" },
      { rule_set: ["geosite-cn"], outbound: "direct" },
      { ip_cidr: ["10.0.0.0/8"], outbound: "PROXY" },
    ]);
    expect(parsed.route.final).toBe("PROXY");
  });

  test("blockAds injects block outbound + rule before user rules", async () => {
    const created = await api("POST", "/api/sub-profiles", {
      name: "广告拦截",
      routeRules: [{ match: "geosite", value: "cn", outbound: "direct" }],
      finalOutbound: "PROXY",
      options: { blockAds: true },
    });
    const { profile } = (await created.json()) as { profile: { id: string } };
    const db = getDb();
    const [row] = db.select().from(subProfiles).where(eq(subProfiles.id, profile.id)).all();
    const resolved = resolveProfile(row);
    const { body } = renderSingbox(payload, { profile: resolved });
    const parsed = JSON.parse(body);
    expect(parsed.outbounds.some((o: { type: string; tag: string }) => o.type === "block" && o.tag === "block")).toBe(true);
    expect(parsed.route.rules[1]).toEqual({ rule_set: ["geosite-category-ads-all"], outbound: "block" });
    expect(parsed.route.rules[2]).toEqual({ rule_set: ["geosite-cn"], outbound: "direct" });
    const setTags = parsed.route.rule_set.map((rs: { tag: string }) => rs.tag);
    expect(setTags).toContain("geosite-category-ads-all");
    expect(setTags).toContain("geosite-cn");

    const clash = renderClash(payload, { profile: resolved });
    expect(clash.body).toContain("REJECT");
  });

  test("custom final outbound is honored", async () => {
    const created = await api("POST", "/api/sub-profiles", {
      name: "全局直连测试",
      routeRules: [],
      finalOutbound: "direct",
    });
    const { profile } = (await created.json()) as { profile: { id: string } };
    const db = getDb();
    const [row] = db.select().from(subProfiles).where(eq(subProfiles.id, profile.id)).all();
    const { body } = renderSingbox(payload, { profile: resolveProfile(row) });
    expect(JSON.parse(body).route.final).toBe("direct");
    const clash = renderClash(payload, { profile: resolveProfile(row) });
    expect(clash.body).toContain("MATCH,DIRECT");
  });

  test("clash rules carry the profile rules", async () => {
    const created = await api("POST", "/api/sub-profiles", {
      name: "clash 档案",
      routeRules: [
        { match: "domain_suffix", value: ".cn", outbound: "direct" },
        { match: "domain_keyword", value: "github", outbound: "PROXY" },
      ],
      finalOutbound: "PROXY",
    });
    const { profile } = (await created.json()) as { profile: { id: string } };
    const db = getDb();
    const [row] = db.select().from(subProfiles).where(eq(subProfiles.id, profile.id)).all();
    const { body } = renderClash(payload, { profile: resolveProfile(row) });
    expect(body).toContain("DOMAIN-SUFFIX,.cn,DIRECT");
    expect(body).toContain("DOMAIN-KEYWORD,github,PROXY");
    expect(body).toContain("GEOIP,LAN,DIRECT");
    expect(body).toContain("MATCH,PROXY");
  });
});

describe("sub profiles: token binding", () => {
  let tokenId = "";
  let subUrlPath = "";
  let profileId = "";

  test("issue token + bind profile; public endpoint renders with bound profile", async () => {
    // create a user through the API so the token has something to render
    await api("POST", "/api/inbounds", {
      serverId: "local",
      tag: "prof-vless",
      type: "vless",
      listenPort: 18500,
      config: { serverName: "www.microsoft.com" },
    });
    const db = getDb();
    const inb = db.select().from(require("../src/db/schema").inbounds).all().at(-1);
    const ures = await api("POST", "/api/users", { username: "profileuser", inboundIds: [inb.id] });
    expect(ures.status).toBe(201);
    const user = (await ures.json()) as { id: string };

    const created = await api("POST", "/api/sub-profiles", {
      name: "绑定档案",
      routeRules: [{ match: "domain_suffix", value: ".bindtest", outbound: "direct" }],
      finalOutbound: "PROXY",
    });
    const { profile } = (await created.json()) as { profile: { id: string } };
    profileId = profile.id;

    const tok = await api("POST", "/api/subs", { userId: user.id, profileId });
    expect(tok.status).toBe(201);
    const { token, subUrl } = (await tok.json()) as { token: { id: string }; subUrl: string };
    tokenId = token.id;
    const rot = await api("POST", `/api/subs/${tokenId}/rotate`);
    const { subUrl: url2 } = (await rot.json()) as { subUrl: string };
    subUrlPath = url2.replace(/^https?:\/\/[^/]+/, "");

    const res = await app.request(`http://localhost:5800${subUrlPath}?target=singbox`);
    expect(res.status).toBe(200);
    const parsed = JSON.parse(await res.text());
    expect(parsed.route.rules).toContainEqual({ domain_suffix: ".bindtest", outbound: "direct" });
  });

  test("unbinding falls back to the default profile", async () => {
    const un = await api("PATCH", `/api/subs/${tokenId}`, { profileId: null });
    expect(un.status).toBe(200);
    const res = await app.request(`http://localhost:5800${subUrlPath}?target=singbox`);
    const parsed = JSON.parse(await res.text());
    expect(parsed.route.rules).not.toContainEqual({ domain_suffix: ".bindtest", outbound: "direct" });
    expect(parsed.route.rules).toContainEqual({ rule_set: ["geosite-cn"], outbound: "direct" });
  });

  test("binding to a deleted profile falls back to default", async () => {
    const re = await api("PATCH", `/api/subs/${tokenId}`, { profileId });
    expect(re.status).toBe(200);
    // delete the profile → token rows are unbound by the delete handler
    const del = await api("DELETE", `/api/sub-profiles/${profileId}`);
    expect(del.status).toBe(200);
    const db = getDb();
    const [tok] = db.select().from(subTokens).where(eq(subTokens.id, tokenId)).all();
    expect(tok.profileId).toBeNull();
    const profile = profileForToken(tok);
    expect(profile.rules).toEqual([{ match: "geosite", value: "cn", outbound: "direct" }]);
  });

  test("binding an unknown profile id is rejected", async () => {
    const res = await api("PATCH", `/api/subs/${tokenId}`, { profileId: "no-such-profile" });
    expect(res.status).toBe(404);
  });

  test("subscription token management API still requires auth for profile ops", async () => {
    const saved = cookie;
    cookie = "";
    const res = await app.request("http://localhost:5800/api/subs/whatever", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profileId: null }),
    });
    expect(res.status).toBe(401);
    cookie = saved;
  });
});

describe("sub profiles: renderer robustness", () => {
  test("invalid stored rules are skipped with warnings; unknown outbound falls back", () => {
    const profile = resolveProfile({
      id: "x",
      name: "坏数据",
      routeRules: [
        { match: "geosite", value: "cn", outbound: "direct" },
        { match: "nope", value: "x", outbound: "whatever" },
        "garbage",
      ],
      finalOutbound: "PROXY",
      options: {},
    });
    expect(profile.warnings.length).toBeGreaterThanOrEqual(2);
    expect(profile.rules).toEqual([{ match: "geosite", value: "cn", outbound: "direct" }]);

    const inbound = {
      id: "i3",
      serverId: "local",
      tag: "t",
      type: "vless",
      listen: "::",
      listenPort: 1,
      enabled: true,
      config: {},
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    } as const;
    const payload = {
      nodes: [{ inbound, credential: { uuid: "u" }, host: "h", username: "a" }],
      user: { username: "a", usedBytes: 0, quotaBytes: 0, expiresAt: null },
    };
    const { body, warnings } = renderSingbox(payload, { profile });
    const parsed = JSON.parse(body);
    expect(parsed.route.rules).toEqual([
      { ip_is_private: true, outbound: "direct" },
      { rule_set: ["geosite-cn"], outbound: "direct" },
    ]);
    expect(warnings.length).toBeGreaterThanOrEqual(2);
  });
});
