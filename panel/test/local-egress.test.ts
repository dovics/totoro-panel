import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { app, bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { resetDb } from "./helpers";
import { inbounds, users, userInbound, servers, configState } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { encrypt } from "../src/lib/crypto";
import { getLocalEgress } from "../src/lib/egress";
import { stopAllLocal } from "../src/singbox/supervisor";
import { newId } from "../src/lib/auth";

process.env.TOTORO_MASTER_KEY = "test-egress-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-egress";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";
process.env.TOTORO_CONFIG_DIR = "./.tmp-test-egress-configs";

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

beforeAll(() => {
  resetDb();
  bootstrap();
});

afterAll(() => {
  try {
    stopAllLocal();
  } catch {
    /* nothing running */
  }
});

describe("local egress API", () => {
  test("unauthenticated requests are rejected", async () => {
    const res = await app.request("http://localhost/api/local-egress");
    expect(res.status).toBe(401);
  });

  test("login", async () => {
    const res = await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    expect(res.status).toBe(200);
  });

  test("GET returns defaults when unset, password never present", async () => {
    const res = await api("GET", "/api/local-egress");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.enabled).toBe(false);
    expect(body.port).toBe(2080);
    expect(body.listenHost).toBe("127.0.0.1");
    const auth = body.auth as Record<string, unknown>;
    expect(auth.hasPassword).toBe(false);
    expect(JSON.stringify(body)).not.toContain('"password"');
  });

  test("PUT validates port range and auth format", async () => {
    const badPort = await api("PUT", "/api/local-egress", { port: 70000 });
    expect(badPort.status).toBe(400);
    const badPort2 = await api("PUT", "/api/local-egress", { port: 0 });
    expect(badPort2.status).toBe(400);
    const badHost = await api("PUT", "/api/local-egress", { listenHost: "not-an-ip" });
    expect(badHost.status).toBe(400);
    const badAuth = await api("PUT", "/api/local-egress", {
      auth: { username: "u".repeat(200), password: "p" },
    });
    expect(badAuth.status).toBe(400);
    const ok = await api("PUT", "/api/local-egress", { port: 2081 });
    expect(ok.status).toBe(200);
  });

  test("PUT persists settings (config-state follows settings after apply)", async () => {
    const res = await api("PUT", "/api/local-egress", { port: 2081, enabled: false });
    expect(res.status).toBe(200);
    const stored = getLocalEgress();
    expect(stored.port).toBe(2081);
    expect(stored.enabled).toBe(false);
    // config preview (same render path as apply) carries no egress blocks
    const preview = await api("GET", "/api/servers/local/config-preview");
    const pj = (await preview.json()) as { json: Record<string, unknown> };
    expect(JSON.stringify(pj.json)).not.toContain("egress-mixed");
  });

  test("enabled without chain target: config still applies, degraded to direct", async () => {
    const res = await api("PUT", "/api/local-egress", { enabled: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; degraded?: string; warnings: string[] };
    expect(body.ok).toBe(true);
    expect(body.degraded).toBeTruthy();
    expect(body.warnings.join("")).toContain("降级");
    const [state] = getDb().select().from(configState).where(eq(configState.serverId, "local")).all();
    expect(state?.status).toBe("ok");
    expect(state?.configJson).toContain("egress-mixed");
    // EGRESS selector falls back to direct-only
    const cfg = JSON.parse(state!.configJson!);
    const selector = cfg.outbounds.find((o: { tag: string }) => o.tag === "EGRESS");
    expect(selector.outbounds).toEqual(["direct"]);
    await api("PUT", "/api/local-egress", { enabled: false });
  });

  test("chain resolution renders vless outbound from DB credentials", async () => {
    const db = getDb();
    db.insert(servers).values({
      id: "srv-chain",
      name: "chain-srv",
      type: "ssh",
      publicHost: "203.0.113.9",
      host: "chain-srv",
      port: 22,
      username: "root",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }).run();
    db.insert(inbounds).values({
      id: "inb-chain",
      serverId: "srv-chain",
      tag: "chain-vless",
      type: "vless",
      listen: "::",
      listenPort: 443,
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
    const userId = newId();
    db.insert(users).values({
      id: userId,
      username: "chainuser",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }).run();
    db.insert(userInbound).values({
      id: newId(),
      userId,
      inboundId: "inb-chain",
      credential: encrypt(JSON.stringify({ uuid: "b831381d-6324-4d53-ad4f-8cda48b30811" })),
      createdAt: new Date().toISOString(),
    }).run();

    const res = await api("PUT", "/api/local-egress", {
      enabled: true,
      port: 2082,
      chainServerId: "srv-chain",
      chainInboundId: "inb-chain",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; degraded?: string };
    expect(body.ok).toBe(true);
    expect(body.degraded).toBeUndefined();

    const [state] = getDb().select().from(configState).where(eq(configState.serverId, "local")).all();
    const cfg = JSON.parse(state?.configJson ?? "{}");
    const mixed = cfg.inbounds.find((i: { type: string }) => i.type === "mixed");
    expect(mixed).toBeTruthy();
    expect(mixed.tag).toBe("egress-mixed");
    expect(mixed.listen).toBe("127.0.0.1");
    expect(mixed.listen_port).toBe(2082);
    const chainOut = cfg.outbounds.find((o: { tag: string }) => o.tag === "chain-chain-srv");
    expect(chainOut).toBeTruthy();
    expect(chainOut.type).toBe("vless");
    expect(chainOut.uuid).toBe("b831381d-6324-4d53-ad4f-8cda48b30811");
    expect(chainOut.flow).toBe("xtls-rprx-vision");
    expect(chainOut.server).toBe("203.0.113.9");
    expect(chainOut.server_port).toBe(443);
    expect(chainOut.tls.reality.public_key).toBe("wLnOGH1jsXus8ocqHy0vtVa7BY18Hj96_tPkGCY8kiI");
    expect(chainOut.tls.utls.fingerprint).toBe("chrome");
    const selector = cfg.outbounds.find((o: { tag: string }) => o.tag === "EGRESS");
    expect(selector.outbounds).toEqual(["chain-chain-srv", "direct"]);
    expect(selector.default).toBe("chain-chain-srv");
    expect(cfg.route.rules).toContainEqual({ inbound: ["egress-mixed"], outbound: "EGRESS" });
    // server inbounds keep their direct semantics
    expect(cfg.outbounds).toContainEqual({ type: "direct", tag: "direct" });
    await api("PUT", "/api/local-egress", { enabled: false, port: 2080 });
  });

  test("audit trail records local-egress.update without the password", async () => {
    const res = await api("PUT", "/api/local-egress", {
      enabled: true,
      auth: { username: "alice", password: "secret-pw" },
    });
    expect(res.status).toBe(200);
    const stored = getLocalEgress();
    expect(stored.auth.password).toBe("secret-pw");
    const auditRes = await api("GET", "/api/audit?limit=50");
    const page = (await auditRes.json()) as { items: Array<{ action: string; detail: string }> };
    const entry = page.items.find((a) => a.action === "local-egress.update");
    expect(entry).toBeTruthy();
    expect(entry!.detail).toContain("auth=on");
    expect(entry!.detail).not.toContain("secret-pw");
    // applied config carries the mixed auth
    const [state] = getDb().select().from(configState).where(eq(configState.serverId, "local")).all();
    const cfg = JSON.parse(state!.configJson!);
    const mixed = cfg.inbounds.find((i: { type: string }) => i.type === "mixed");
    expect(mixed.users).toEqual([{ username: "alice", password: "secret-pw" }]);
    // reset: disable + clear auth
    const clear = await api("PUT", "/api/local-egress", {
      enabled: false,
      auth: { username: "", password: "" },
    });
    expect(clear.status).toBe(200);
    expect(getLocalEgress().auth.password).toBe("");
  });

  test("status endpoint reports supervisor + apply state", async () => {
    const res = await api("GET", "/api/local-egress/status");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    // last test reset egress to disabled; the status read reflects settings
    expect("enabled" in body).toBe(true);
    expect("running" in body).toBe(true);
    expect("pid" in body).toBe(true);
    expect("lastError" in body).toBe(true);
    expect("applyStatus" in body).toBe(true);
    expect("chain" in body).toBe(true);
  });
});
