import { describe, test, expect, beforeEach } from "bun:test";
import { parseRemoteConfig } from "../src/singbox/import";
import { cachePreview, getPreview, dropPreview, applyImport, maskPlan, type ImportDecision } from "../src/singbox/import-client";
import { resetDb } from "./helpers";
import { getDb } from "../src/db";
import { servers, users, userInbound, inbounds } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { decrypt } from "../src/lib/crypto";
import { realityKeypairLocal } from "../src/singbox/generate";

const kp = realityKeypairLocal();

const CONFIG = {
  inbounds: [
    {
      type: "vless",
      tag: "vless-main",
      listen: "::",
      listen_port: 443,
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
      tag: "hy2",
      listen_port: 36712,
      users: [{ name: "alice", password: "alice-hy2-pw" }],
      obfs: { type: "salamander", password: "obfs-pw" },
      tls: { enabled: true, certificate: "CERT_PEM_INLINE", key: "KEY_PEM_INLINE" },
    },
  ],
  outbounds: [{ type: "direct", tag: "direct" }],
};

/** Insert a server row and return its id. */
function mkServer(name: string): string {
  const id = `srv-${name}`;
  getDb()
    .insert(servers)
    .values({ id, name, type: "ssh", host: "203.0.113.10", authMode: "ssh-config" })
    .run();
  return id;
}

beforeEach(() => resetDb());

describe("preview cache", () => {
  test("cache/get/drop round trip, serverId-bound", () => {
    const plan = parseRemoteConfig({ configText: JSON.stringify(CONFIG) });
    const entry = cachePreview("srv-a", plan, JSON.stringify(CONFIG));
    expect(getPreview(entry.id, "srv-a")).not.toBeNull();
    expect(getPreview(entry.id, "srv-b")).toBeNull();
    dropPreview(entry.id);
    expect(getPreview(entry.id, "srv-a")).toBeNull();
  });

  test("entries expire after the TTL", () => {
    const plan = parseRemoteConfig({ configText: JSON.stringify(CONFIG) });
    const entry = cachePreview("srv-a", plan, "{}");
    // age the entry beyond the TTL
    (entry as unknown as { createdAt: number }).createdAt = Date.now() - 11 * 60 * 1000;
    expect(getPreview(entry.id, "srv-a")).toBeNull();
  });
});

describe("maskPlan", () => {
  test("hides credentials but keeps structure", () => {
    const plan = parseRemoteConfig({ configText: JSON.stringify(CONFIG) });
    const masked = maskPlan(plan);
    const vless = masked.inbounds[0]!;
    expect(vless.config.realityPrivateKey).toBe("***" + kp.privateKey.slice(-4));
    expect(vless.config.realityPublicKey).toBe(kp.publicKey); // public stays visible
    expect(vless.users[0]!.uuid).toBe("***lice"); // last 4 of "u-uuid-alice"
    expect(masked.inbounds[1]!.config.tlsCert).toBe("***PEM***");
    expect(masked.inbounds[1]!.config.tlsKey).toContain("***");
    // original plan untouched
    expect(plan.inbounds[0]!.users[0]!.uuid).toBe("u-uuid-alice");
  });
});

describe("applyImport", () => {
  test("imports inbounds + users + links inside one transaction", async () => {
    const serverId = mkServer("full");
    const plan = parseRemoteConfig({ configText: JSON.stringify(CONFIG) });
    const entry = cachePreview(serverId, plan, JSON.stringify(CONFIG));
    const decisions: ImportDecision = { importInboundIndexes: [0, 1] };

    const result = await applyImport(serverId, entry.id, decisions);
    expect(result.ok).toBe(true);
    expect(result.importedInboundIds).toHaveLength(2);
    expect(result.importedUsernames.sort()).toEqual(["alice", "alice-2", "bob"].sort());

    const db = getDb();
    const srvInbounds = db.select().from(inbounds).where(eq(inbounds.serverId, serverId)).all();
    expect(srvInbounds.map((i) => i.tag).sort()).toEqual(["hy2", "vless-main"]);
    const vless = srvInbounds.find((i) => i.tag === "vless-main")!;
    expect(vless.config.realityPrivateKey).toBe(kp.privateKey);

    // bob: non-vision flow user imported with verbatim uuid
    const bob = db.select().from(users).where(eq(users.username, "bob")).all()[0]!;
    const bobLinks = db.select().from(userInbound).where(eq(userInbound.userId, bob.id)).all();
    expect(bobLinks).toHaveLength(1);
    const cred = JSON.parse(decrypt(bobLinks[0]!.credential)) as { uuid?: string };
    expect(cred.uuid).toBe("u-uuid-bob");

    // alice's second occurrence (hy2) got alice-2
    const alice2 = db.select().from(users).where(eq(users.username, "alice-2")).all()[0]!;
    const alice2Links = db.select().from(userInbound).where(eq(userInbound.userId, alice2.id)).all();
    const cred2 = JSON.parse(decrypt(alice2Links[0]!.credential)) as { password?: string };
    expect(cred2.password).toBe("alice-hy2-pw");
  });

  test("decision filtering: skip users, skip inbounds, rename tag/username", async () => {
    const serverId = mkServer("filtered");
    const plan = parseRemoteConfig({ configText: JSON.stringify(CONFIG) });
    const entry = cachePreview(serverId, plan, "{}");
    const decisions: ImportDecision = {
      importInboundIndexes: [0],
      skipUsernames: ["bob"],
      tagRenames: { "vless-main": "main-entry" },
      usernameRenames: { alice: "alice-imported" },
    };
    const result = await applyImport(serverId, entry.id, decisions);
    expect(result.ok).toBe(true);
    expect(result.importedInboundIds).toHaveLength(1);
    expect(result.skippedUsers).toEqual(["bob"]);

    const db = getDb();
    const srvInbounds = db.select().from(inbounds).where(eq(inbounds.serverId, serverId)).all();
    expect(srvInbounds[0]!.tag).toBe("main-entry");
    const names = db.select().from(users).all().map((u) => u.username);
    expect(names).toContain("alice-imported");
    expect(names).not.toContain("bob");
    expect(names).not.toContain("alice-imported-2");
  });

  test("re-running with the same preview is idempotent (no dup links)", async () => {
    const serverId = mkServer("idem");
    const plan = parseRemoteConfig({ configText: JSON.stringify(CONFIG) });
    const entry = cachePreview(serverId, plan, "{}");
    const decisions: ImportDecision = { importInboundIndexes: [0] };
    const first = await applyImport(serverId, entry.id, decisions);
    expect(first.ok).toBe(true);
    // preview dropped after success -> second run fails cleanly
    const second = await applyImport(serverId, entry.id, decisions);
    expect(second.ok).toBe(false);
    expect(second.error).toMatch(/预览已过期/);
    // and the DB has exactly one link set
    const links = getDb().select().from(userInbound).all();
    expect(links).toHaveLength(2);
  });

  test("existing username collision creates a -2 suffix, keeps remote credential", async () => {
    const serverId = mkServer("coll");
    const db = getDb();
    db.insert(users).values({ id: "u-pre", username: "alice" }).run();
    const plan = parseRemoteConfig({ configText: JSON.stringify(CONFIG) });
    const entry = cachePreview(serverId, plan, "{}");
    const result = await applyImport(serverId, entry.id, { importInboundIndexes: [0] });
    expect(result.ok).toBe(true);
    const imported = db.select().from(users).all().map((u) => u.username);
    expect(imported).toContain("alice");
    expect(imported).toContain("alice-2");
    const alice2 = db.select().from(users).where(eq(users.username, "alice-2")).all()[0]!;
    const link = db.select().from(userInbound).where(eq(userInbound.userId, alice2.id)).all()[0]!;
    const cred = JSON.parse(decrypt(link.credential)) as { uuid?: string };
    expect(cred.uuid).toBe("u-uuid-alice");
  });

  test("stale/foreign preview id is rejected", async () => {
    const serverId = mkServer("stale");
    const result = await applyImport(serverId, "nope", { importInboundIndexes: [0] });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/预览已过期或不存在/);
  });
});
