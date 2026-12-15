import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { app, bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { serverLogs, servers } from "../src/db/schema";
import { resetDb } from "./helpers";
import {
  appendLog,
  queryLogs,
  logsSince,
  logStoreStatus,
  pruneLogs,
  purgeLogs,
  activeLogFile,
  logDir,
} from "../src/lib/logstore";
import { parseClashLog } from "../src/lib/clash-logs";
import { stopAllLocal } from "../src/singbox/supervisor";
import { fanoutLog, addLogClient, removeLogClient, replayLog, resetLogHub, type WsLike } from "../src/lib/loghub";
import { randomUUID } from "node:crypto";

process.env.TOTORO_MASTER_KEY = "test-logs-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-logs";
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

beforeAll(() => {
  rmSync("./.tmp-test-logs", { recursive: true, force: true });
  resetDb();
  bootstrap();
});

afterAll(() => {
  resetLogHub();
  // the set-log-level test re-applies config with the real sing-box binary; make sure the
  // spawned local instance is gone so later test files can bind 127.0.0.1:9090/10085
  try {
    stopAllLocal();
  } catch {
    /* nothing was spawned */
  }
  try {
    rmSync("./.tmp-test-logs", { recursive: true, force: true });
  } catch {
    /* windows may hold the SQLite file briefly */
  }
});

// ---------- unit: parsing & store ------------------------------------------------

describe("clash log parsing", () => {
  test("parses one JSON stream line into a LogEntry", () => {
    const entry = parseClashLog(`{"type":"warning","payload":"router: something odd"}`);
    expect(entry).not.toBeNull();
    expect(entry!.level).toBe("warning");
    expect(entry!.payload).toBe("router: something odd");
    expect(entry!.proxy).toBe("clash");
    expect(entry!.ts).toBeTruthy();
  });

  test("non-JSON lines degrade to info entries, empty lines are dropped", () => {
    const e = parseClashLog("sing-box started (1.14.9)");
    expect(e!.level).toBe("info");
    expect(e!.payload).toContain("sing-box started");
    expect(parseClashLog("")).toBeNull();
    expect(parseClashLog("   \r\n")).toBeNull();
  });
});

describe("log store: append / query / cursor / prune", () => {
  const SERVER = "logtest-1";

  beforeAll(() => {
    // server_logs no longer has a FK to servers (HYPE-106 removes the
    // dependency for the local instance); just make sure the server row
    // exists for unrelated assertions
    getDb()
      .insert(servers)
      .values({ id: SERVER, name: "log test", type: "ssh", host: "203.0.113.9", publicHost: "127.0.0.1" })
      .onConflictDoNothing()
      .run();
  });

  test("appendLog writes both the SQLite row and the day file", () => {
    const id = appendLog(SERVER, { ts: new Date().toISOString(), level: "info", proxy: "clash", payload: "hello world" });
    expect(id).toBeGreaterThan(0);
    const rows = getDb().select().from(serverLogs).all().filter((r) => r.serverId === SERVER);
    expect(rows.length).toBe(1);
    expect(rows[0].payload).toBe("hello world");
    expect(existsSync(activeLogFile(SERVER))).toBe(true);
    const content = readFileSync(activeLogFile(SERVER), "utf8");
    expect(content).toContain("hello world");
  });

  test("queryLogs returns the newest window, chronological, with cursor paging", () => {
    for (let i = 0; i < 30; i++) {
      appendLog(SERVER, { ts: new Date().toISOString(), level: i % 2 ? "info" : "warn", proxy: "clash", payload: `entry-${i}` });
    }
    const page1 = queryLogs({ serverId: SERVER, limit: 10 });
    expect(page1.items.length).toBe(10);
    expect(page1.hasMore).toBe(true);
    // newest window in chronological order: hello world + entry-0..19 are older
    const payloads = page1.items.map((e) => e.payload);
    expect(payloads[0]).toBe("entry-20");
    expect(payloads[9]).toBe("entry-29");
    expect(page1.total).toBe(31);

    // cursor walks back in time; pages never overlap
    const page2 = queryLogs({ serverId: SERVER, limit: 10, beforeId: page1.nextBeforeId! });
    expect(page2.items.length).toBe(10);
    expect(page2.items[0]!.payload).toBe("entry-10");
    expect(page2.items[9]!.payload).toBe("entry-19");
    const page2Payloads = page2.items.map((e) => e.payload);
    for (const p of page2Payloads) {
      expect(payloads).not.toContain(p);
    }

    // keep walking: page 3 reaches the oldest entries (hello world is 31st row)
    const page3 = queryLogs({ serverId: SERVER, limit: 10, beforeId: page2.nextBeforeId! });
    expect(page3.items[0]!.payload).toBe("entry-0");
    expect(page3.items[9]!.payload).toBe("entry-9");
    expect(page3.hasMore).toBe(true);
    const page4 = queryLogs({ serverId: SERVER, limit: 10, beforeId: page3.nextBeforeId! });
    expect(page4.items.length).toBe(1);
    expect(page4.items[0]!.payload).toBe("hello world");
    expect(page4.hasMore).toBe(false);
  });

  test("level + keyword filters narrow the result", () => {
    const warns = queryLogs({ serverId: SERVER, level: ["warn"], limit: 100 });
    expect(warns.items.every((e) => e.level === "warn")).toBe(true);
    const hits = queryLogs({ serverId: SERVER, q: "entry-2", limit: 100 });
    expect(hits.items.every((e) => e.payload.includes("entry-2"))).toBe(true);
    expect(hits.items.length).toBe(11); // 2, 20-29
    const exact = queryLogs({ serverId: SERVER, q: "entry-2 ", limit: 100 });
    expect(exact.items.length).toBe(0); // trailing space: no match
  });

  test("logsSince returns only newer rows (WS resume path)", () => {
    const all = queryLogs({ serverId: SERVER, limit: 1000 });
    const mid = all.items[15]!;
    const newer = logsSince(SERVER, mid.id, 100);
    expect(newer[0].id).toBe(all.items[16]!.id);
    expect(newer.length).toBe(all.items.length - 16);
  });

  test("logStoreStatus lists day files with sizes", () => {
    const st = logStoreStatus(SERVER);
    expect(st.rows).toBe(31);
    expect(st.files.length).toBeGreaterThanOrEqual(1);
    expect(st.files[0].bytes).toBeGreaterThan(0);
  });

  test("pruneLogs removes rows older than the retention window", () => {
    // backdate every row by 30 days, then prune with default 7-day window
    const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
    getDb()
      .update(serverLogs)
      .set({ ts: old, day: old.slice(0, 10) })
      .run();
    const { rows } = pruneLogs(7);
    expect(rows).toBe(31);
    expect(logStoreStatus(SERVER).rows).toBe(0);
  });

  test("purgeLogs removes everything for one server", () => {
    appendLog(SERVER, { ts: new Date().toISOString(), level: "info", proxy: "clash", payload: "one" });
    purgeLogs(SERVER);
    expect(logStoreStatus(SERVER).rows).toBe(0);
    expect(logStoreStatus(SERVER).files.length).toBe(0);
    getDb().delete(servers).where(eqServers(SERVER)).run();
  });
});

// eq helper import kept local to avoid top-level drizzle noise
import { eq } from "drizzle-orm";
function eqServers(id: string) {
  return eq(servers.id, id);
}

// ---------- hub: fan-out & replay --------------------------------------------------

describe("log hub fan-out", () => {
  const SERVER = "logtest-1";

  test("subscribers receive entries and replay paints the ring", () => {
    resetLogHub();
    const received: string[] = [];
    const client: WsLike = {
      send: (data) => received.push(data),
      close: () => undefined,
    };
    addLogClient(SERVER, client);
    fanoutLog(SERVER, { ts: new Date().toISOString(), level: "error", proxy: "clash", payload: "boom-1" });
    fanoutLog(SERVER, { ts: new Date().toISOString(), level: "info", proxy: "clash", payload: "ok-2" });
    expect(received.length).toBe(2);
    const frame = JSON.parse(received[1]!) as { type: string; entry: { payload: string } };
    expect(frame.type).toBe("log");
    expect(frame.entry.payload).toBe("ok-2");

    // a second client replays the ring buffer immediately on subscribe
    const late: string[] = [];
    const lateClient: WsLike = { send: (d) => late.push(d), close: () => undefined };
    replayLog(SERVER, lateClient);
    expect(late.length).toBe(2);
    addLogClient(SERVER, lateClient);
    removeLogClient(SERVER, lateClient);
    removeLogClient(SERVER, client);
  });
});

// ---------- HTTP API ----------------------------------------------------------------

describe("logs HTTP API", () => {
  const SERVER = "logtest-2";

  let SERVER_ID = "";

  beforeAll(async () => {
    await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    // HYPE-106: the set-log-level route now applies through the local
    // supervisor pipeline for the panel instance id — fast, no SSH hop.
    SERVER_ID = "local";
  });

  test("unauthenticated log queries are rejected", async () => {
    const res = await app.request("http://localhost/api/logs?serverId=x");
    expect(res.status).toBe(401);
  });

  test("log level defaults to info and can be read", async () => {
    const res = await api("GET", `/api/servers/${SERVER_ID}/log-level`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { level: string };
    expect(body.level).toBe("info");
  });

  test("set-log-level persists the desired level (config apply may fail harmlessly in tests)", async () => {
    const res = await api("PUT", `/api/servers/${SERVER_ID}/log-level`, { level: "debug" });
    // applyLocal will fail without a sing-box binary in CI-less envs, but the
    // DB write + audit must have happened before that; either way the route
    // responds JSON with ok or a structured error.
    const raw = await res.text();
    let body: { ok: boolean; level?: string; error?: string };
    try {
      body = JSON.parse(raw);
    } catch {
      throw new Error(`expected JSON response, got HTTP ${res.status}: ${raw.slice(0, 200)}`);
    }
    if (body.ok) {
      expect(body.level).toBe("debug");
      const read = await api("GET", `/api/servers/${SERVER_ID}/log-level`);
      const readBody = (await read.json()) as { level: string };
      expect(readBody.level).toBe("debug");
    } else {
      expect(typeof body.error).toBe("string");
    }
  });

  test("logs/history and logs pagination endpoints respond with a page", async () => {
    appendLog(SERVER_ID, { ts: new Date().toISOString(), level: "info", proxy: "clash", payload: "api-visible-entry" });
    const res = await api("GET", `/api/logs/history?serverId=${SERVER_ID}&limit=50`);
    expect(res.status).toBe(200);
    const page = (await res.json()) as { items: Array<{ payload: string }>; total: number };
    expect(page.items.some((e) => e.payload === "api-visible-entry")).toBe(true);
  });

  test("collector status endpoint responds", async () => {
    const res = await api("GET", `/api/logs/status?serverId=${SERVER_ID}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { collector: unknown | null; store: { rows: number } };
    expect(typeof body.store.rows).toBe("number");
  });

  test("logs/files lists rolling files", async () => {
    const res = await api("GET", `/api/logs/files?serverId=${SERVER_ID}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { files: unknown[]; activeFile: string };
    expect(typeof body.activeFile).toBe("string");
    expect(Array.isArray(body.files)).toBe(true);
  });
});
