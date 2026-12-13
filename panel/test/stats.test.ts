/**
 * Stage 6 (HYPE-87) backend tests: traffic sampling math, quota usage /
 * enforcement and the stats API. gRPC transport itself is exercised in
 * dedicated integration tests; here the protobuf + persistence layers are
 * tested through __internals and real DB state.
 */
import { describe, test, expect, beforeAll, beforeEach } from "bun:test";
import { app, bootstrap } from "../src/index";
import { resetDb } from "./helpers";
import { getDb } from "../src/db";
import { users, inbounds, userInbound, servers, trafficSamples, quotaEvents } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { __internals as statsInternals, sampleServer } from "../src/lib/stats";
import { quotaUsage, enforceQuotas, __internals as quotaInternals } from "../src/lib/quota";
import { quotaEngineStatus } from "../src/lib/quota-engine";

const { parseStatsResponse, queryStatsProto, grpcFrame, userIdForTag, appendSample, sampleId, hourStartOf } = statsInternals;

process.env.TOTORO_MASTER_KEY = "test-stats-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-data";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";

// ---- protobuf codec -----------------------------------------------------------

describe("stats protobuf codec", () => {
  test("queryStatsProto encodes pattern=\"\" + reset flag", () => {
    expect([...queryStatsProto(false)]).toEqual([0x0a, 0x00]);
    expect([...queryStatsProto(true)]).toEqual([0x0a, 0x00, 0x10, 0x01]);
  });

  test("grpcFrame wraps payload with 5-byte prefix", () => {
    const f = grpcFrame(Buffer.from([1, 2, 3]));
    expect(f[0]).toBe(0);
    expect(f.readUInt32BE(1)).toBe(3);
  });

  test("parseStatsResponse decodes user counters", () => {
    // build Stat{name="user>>>u_abc>>>traffic>>>uplink", value=12345}
    const name = "user>>>u_abc>>>traffic>>>uplink";
    const nameBytes = Buffer.from(name, "utf8");
    const stat = Buffer.concat([
      Buffer.from([0x0a, nameBytes.length]), nameBytes,
      Buffer.from([0x10]), Buffer.from([0xb9, 0x60]), // varint 12345
    ]);
    const body = Buffer.concat([Buffer.from([0x0a, stat.length]), stat]);
    const stats = parseStatsResponse(body);
    expect(stats).toHaveLength(1);
    expect(stats[0]!.name).toBe(name);
    expect(stats[0]!.value).toBe(12345);
  });

  test("parseStatsResponse handles multi-value counters", () => {
    const mk = (name: string, value: number) => {
      const nb = Buffer.from(name);
      const vbytes: number[] = [];
      let v = value;
      do {
        let byte = v & 0x7f;
        v >>>= 7;
        if (v) byte |= 0x80;
        vbytes.push(byte);
      } while (v);
      const stat = Buffer.concat([Buffer.from([0x0a, nb.length]), nb, Buffer.from([0x10]), Buffer.from(vbytes)]);
      return Buffer.concat([Buffer.from([0x0a, stat.length]), stat]);
    };
    const body = Buffer.concat([
      mk("user>>>u_1>>>traffic>>>uplink", 100),
      mk("user>>>u_1>>>traffic>>>downlink", 9_000_000),
      mk("inbound>>>in-x>>>traffic>>>uplink", 7),
    ]);
    const stats = parseStatsResponse(body);
    expect(stats).toHaveLength(3);
    expect(stats.find((s) => s.name.includes("u_1>>>traffic>>>downlink"))!.value).toBe(9_000_000);
  });
});

// ---- DB mapping -----------------------------------------------------------------

describe("stats persistence", () => {
  beforeEach(() => resetDb());
  beforeEach(() => bootstrap());

  test("userIdForTag maps u_<hex12> to the user id", () => {
    const db = getDb();
    const id = crypto.randomUUID();
    db.insert(users).values({ id, username: "mapper", enabled: true }).run();
    const hex = id.replace(/-/g, "").slice(0, 12);
    expect(userIdForTag(`u_${hex}`)).toBe(id);
    expect(userIdForTag("u_000000000000")).toBeNull();
    expect(userIdForTag("inbound>>>x")).toBeNull();
  });

  test("appendSample accumulates deltas into one row per hour (upsert)", () => {
    const db = getDb();
    const uid = crypto.randomUUID();
    db.insert(users).values({ id: uid, username: "sampler", enabled: true }).run();
    const sid = "local";
    appendSample(sid, uid, 100, 200);
    appendSample(sid, uid, 50, 70); // same hour -> overwrite with latest delta values
    const { hourStart } = hourStartOf();
    const rows = db.select().from(trafficSamples).where(eq(trafficSamples.id, sampleId(sid, uid, hourStart))).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.upBytes).toBe(50);
    expect(rows[0]!.downBytes).toBe(70);
  });
});

// ---- quota ---------------------------------------------------------------------

describe("quota usage + enforcement", () => {
  beforeEach(() => resetDb());
  beforeEach(() => bootstrap());

  function seedUser(opts: { quotaBytes?: number; quotaReset?: string; enabled?: boolean; expiresAt?: string | null }) {
    const db = getDb();
    const id = crypto.randomUUID();
    db.insert(users)
      .values({
        id,
        username: `quota-${id.slice(0, 6)}`,
        enabled: opts.enabled ?? true,
        quotaBytes: opts.quotaBytes ?? 0,
        quotaReset: opts.quotaReset ?? "none",
        expiresAt: opts.expiresAt ?? null,
      })
      .run();
    return id;
  }

  function seedTraffic(userId: string, hourStart: string, up: number, down: number) {
    const db = getDb();
    db.insert(trafficSamples)
      .values({
        id: sampleId("local", userId, hourStart),
        serverId: "local",
        userId,
        hourStart,
        day: hourStart.slice(0, 10),
        upBytes: up,
        downBytes: down,
      })
      .run();
  }

  test("quotaUsage sums the current period (monthly)", () => {
    const db = getDb();
    const id = seedUser({ quotaBytes: 1000, quotaReset: "monthly" });
    const [user] = db.select().from(users).where(eq(users.id, id)).all();
    const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    const lastMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 15)).toISOString();
    seedTraffic(id, monthStart, 300, 400);
    seedTraffic(id, lastMonth, 5_000, 5_000); // outside current period
    const usage = quotaUsage(user!);
    expect(usage.usedBytes).toBe(700);
    expect(usage.exceeded).toBe(false);
  });

  test("quotaUsage flags exceeded", () => {
    const db = getDb();
    const id = seedUser({ quotaBytes: 1000, quotaReset: "monthly" });
    const [user] = db.select().from(users).where(eq(users.id, id)).all();
    const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    seedTraffic(id, monthStart, 600, 500);
    const usage = quotaUsage(user!);
    expect(usage.usedBytes).toBe(1100);
    expect(usage.exceeded).toBe(true);
  });

  test("enforceQuotas disables over-quota user + logs event (no servers configured)", async () => {
    const db = getDb();
    const id = seedUser({ quotaBytes: 1000, quotaReset: "monthly" });
    const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    seedTraffic(id, monthStart, 900, 200);
    const r = await enforceQuotas();
    expect(r.disabled).toHaveLength(1);
    const [after] = db.select().from(users).where(eq(users.id, id)).all();
    expect(after!.enabled).toBe(false);
    const events = db.select().from(quotaEvents).where(eq(quotaEvents.userId, id)).all();
    expect(events).toHaveLength(1);
    expect(events[0]!.event).toBe("disabled");
    expect(events[0]!.reason).toContain("配额");
  });

  test("enforceQuotas disables expired user", async () => {
    const db = getDb();
    const id = seedUser({ expiresAt: new Date(Date.now() - 3600_000).toISOString() });
    const r = await enforceQuotas();
    expect(r.disabled).toHaveLength(1);
    const [after] = db.select().from(users).where(eq(users.id, id)).all();
    expect(after!.enabled).toBe(false);
  });

  test("enforceQuotas leaves healthy users alone", async () => {
    const id = seedUser({ quotaBytes: 1000, quotaReset: "monthly" });
    const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    seedTraffic(id, monthStart, 10, 20);
    const r = await enforceQuotas();
    expect(r.disabled).toHaveLength(0);
    const db = getDb();
    const [after] = db.select().from(users).where(eq(users.id, id)).all();
    expect(after!.enabled).toBe(true);
  });

  test("periodBounds: daily/monthly/none", () => {
    const today = new Date();
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const daily = quotaInternals.periodBounds({ quotaReset: "daily", createdAt: "2025-01-01T00:00:00Z" });
    expect(daily.start).toBe(`${day(today)}T00:00:00.000Z`);
    const monthly = quotaInternals.periodBounds({ quotaReset: "monthly", createdAt: "2025-01-01T00:00:00Z" });
    expect(monthly.start.endsWith("T00:00:00.000Z")).toBe(true);
    expect(monthly.start.slice(8, 10)).toBe("01");
    const none = quotaInternals.periodBounds({ quotaReset: "none", createdAt: "2025-03-03T00:00:00Z" });
    // 'none' floors the baseline to the UTC hour so hour-bucketed samples
    // created in the same hour as `createdAt` still count toward the quota.
    expect(none.start).toBe("2025-03-03T00:00:00.000Z");
    const midHour = quotaInternals.periodBounds({ quotaReset: "none", createdAt: "2025-03-03T05:27:33.123Z" });
    expect(midHour.start).toBe("2025-03-03T05:00:00.000Z");
  });
});

// ---- stats API -------------------------------------------------------------------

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

async function login() {
  cookie = "";
  const res = await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
  if (res.status !== 200) throw new Error(`login failed: ${res.status}`);
}


describe("stats API", () => {
  beforeAll(() => {
    resetDb();
    bootstrap();
    void quotaEngineStatus();
  });

  test("traffic/overview returns quota state per user", async () => {
    await login();
    const db = getDb();
    const uid = crypto.randomUUID();
    db.insert(users).values({ id: uid, username: "ov-user", enabled: true, quotaBytes: 1000, quotaReset: "monthly" }).run();
    const { hourStart, day } = hourStartOf();
    db.insert(trafficSamples).values({
      id: sampleId("local", uid, hourStart), serverId: "local", userId: uid, hourStart, day, upBytes: 100, downBytes: 200,
    }).run();

    const res = await api("GET", "/api/traffic/overview");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { users: Array<{ id: string; usedBytes: number; exceeded: boolean }> };
    const me = body.users.find((u) => u.id === uid);
    expect(me?.usedBytes).toBe(300);
    expect(me?.exceeded).toBe(false);
  });

  test("traffic/daily and hourly series", async () => {
    await login();
    const db = getDb();
    const uid = crypto.randomUUID();
    db.insert(users).values({ id: uid, username: "series-user", enabled: true }).run();
    const { hourStart, day } = hourStartOf();
    db.insert(trafficSamples).values({
      id: sampleId("local", uid, hourStart), serverId: "local", userId: uid, hourStart, day, upBytes: 1, downBytes: 2,
    }).run();

    const daily = await api("GET", `/api/traffic/daily?userId=${uid}&days=7`);
    expect(daily.status).toBe(200);
    const dailyBody = (await daily.json()) as { series: Array<{ day: string; upBytes: number; downBytes: number }> };
    expect(dailyBody.series).toHaveLength(1);
    expect(dailyBody.series[0]!.downBytes).toBe(2);

    const hourly = await api("GET", `/api/traffic/hourly?userId=${uid}&hours=24`);
    const hourlyBody = (await hourly.json()) as { series: Array<{ hourStart: string; downBytes: number }> };
    expect(hourlyBody.series).toHaveLength(1);
  });

  test("unblock re-enables a disabled user", async () => {
    await login();
    const db = getDb();
    const uid = crypto.randomUUID();
    db.insert(users).values({ id: uid, username: "blocked-user", enabled: false }).run();
    db.insert(quotaEvents).values({ id: crypto.randomUUID(), userId: uid, event: "disabled", reason: "测试" }).run();

    const res = await api("POST", `/api/users/${uid}/unblock`);
    expect(res.status).toBe(200);
    const [after] = db.select().from(users).where(eq(users.id, uid)).all();
    expect(after!.enabled).toBe(true);
    const history = await api("GET", `/api/users/${uid}/quota-history`);
    const body = (await history.json()) as { events: Array<{ event: string }> };
    expect(body.events.some((e) => e.event === "restored")).toBe(true);
  });

  test("users/:id/traffic returns bundle with devices + daily", async () => {
    await login();
    const db = getDb();
    const uid = crypto.randomUUID();
    db.insert(users).values({ id: uid, username: "detail-user", enabled: true }).run();
    const res = await api("GET", `/api/users/${uid}/traffic`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: { username: string }; daily: unknown[]; devices: unknown[] };
    expect(body.user.username).toBe("detail-user");
    expect(body.daily).toEqual([]);
  });
});
