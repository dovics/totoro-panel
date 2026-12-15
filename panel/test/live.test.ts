import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import { resetDb } from "./helpers";
import { bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { devices, servers } from "../src/db/schema";
import { eq } from "drizzle-orm";
import {
  ingestConnections,
  liveSnapshot,
  pollStatus,
  recordPollError,
  startPoller,
  stopPoller,
  startLocalPollerSweep,
  stopLocalPollerSweep,
  type ClashConnectionsReply,
} from "../src/lib/live";

process.env.TOTORO_MASTER_KEY = "test-live-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-data";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";

const SERVER_ID = "local";

function replyWith(
  conns: Array<{
    id: string;
    up: number;
    down: number;
    src?: string;
    host?: string;
    process?: string;
    processPath?: string;
  }>,
  totals?: { downloadTotal: number; uploadTotal: number },
): ClashConnectionsReply {
  const t = new Date().toISOString();
  return {
    downloadTotal: totals?.downloadTotal ?? 0,
    uploadTotal: totals?.uploadTotal ?? 0,
    memory: 0,
    connections: conns.map((c) => ({
      id: c.id,
      metadata: {
        network: "tcp",
        type: "text",
        sourceIP: c.src ?? "192.168.1.23",
        sourcePort: "44321",
        destinationIP: "93.184.216.34",
        destinationPort: "443",
        host: c.host,
        process: c.process,
        processPath: c.processPath,
      },
      upload: c.up,
      download: c.down,
      start: t,
      chains: ["proxy-a"],
      rule: "Match",
    })),
  };
}

beforeAll(() => {
  resetDb();
  bootstrap();
});

describe("live snapshot ingest", () => {
  test("first poll registers the device and reports zero rates", () => {
    const snap = ingestConnections(SERVER_ID, replyWith([{ id: "c1", up: 1000, down: 2000 }]));
    expect(snap.connections.length).toBe(1);
    expect(snap.upBps).toBe(0); // no previous sample
    expect(snap.downBps).toBe(0);
    expect(snap.devices.length).toBe(1);
    expect(snap.devices[0].ip).toBe("192.168.1.23");
    expect(snap.devices[0].activeConns).toBe(1);

    const rows = getDb().select().from(devices).all().filter((r) => r.serverId === SERVER_ID);
    expect(rows.length).toBe(1);
    expect(rows[0].ip).toBe("192.168.1.23");
  });

  test("second poll derives per-device rates from deltas", () => {
    ingestConnections(SERVER_ID, replyWith([{ id: "c1", up: 1000, down: 2000 }]));
    const snap = ingestConnections(
      SERVER_ID,
      replyWith([{ id: "c1", up: 3000, down: 6000 }]),
    );
    expect(snap.upBps).toBeGreaterThanOrEqual(0);
    expect(snap.devices[0].upBps).toBeGreaterThanOrEqual(0);
    // device totals equal connection totals
    const conn = snap.connections[0];
    expect(snap.devices[0].upBps).toBe(conn.upBps);
    expect(snap.devices[0].downBps).toBe(conn.downBps);
  });

  test("new source ip creates a second device row; closed conns drop out", () => {
    ingestConnections(SERVER_ID, replyWith([{ id: "c2", up: 0, down: 0, src: "192.168.1.99" }]));
    const rows = getDb().select().from(devices).all().filter((r) => r.serverId === SERVER_ID);
    expect(rows.map((r) => r.ip).sort()).toEqual(["192.168.1.23", "192.168.1.99"]);

    const snap = ingestConnections(SERVER_ID, replyWith([]));
    expect(snap.connections.length).toBe(0);
    // both devices remain listed via persisted last_seen (online window)
    expect(snap.devices.length).toBe(2);
    expect(snap.devices.every((d) => d.activeConns === 0)).toBe(true);
  });

  test("normIp strips ::ffff: prefix and host preferred over ip in dest", () => {
    const snap = ingestConnections(
      SERVER_ID,
      replyWith([{ id: "c3", up: 0, down: 0, src: "::ffff:10.0.0.5", host: "example.com" }]),
    );
    const dev = snap.devices.find((d) => d.ip === "10.0.0.5");
    expect(dev).toBeDefined();
    const conn = snap.connections.find((c) => c.source === "10.0.0.5");
    expect(conn?.dest).toContain("example.com");
  });

  test("snapshot + poll status + error recording", () => {
    expect(liveSnapshot(SERVER_ID)).not.toBeNull();
    recordPollError(SERVER_ID, "tunnel down");
    expect(pollStatus(SERVER_ID).lastPollError).toBe("tunnel down");
    stopPoller(SERVER_ID);
  });
});

describe("local live insights (HYPE-105)", () => {
  afterEach(() => {
    stopPoller(SERVER_ID);
  });

  test("snapshot carries cumulative instance totals from the Clash API", () => {
    const snap = ingestConnections(
      SERVER_ID,
      replyWith([{ id: "tot-1", up: 100, down: 200 }], { downloadTotal: 123_456, uploadTotal: 78_900 }),
    );
    expect(snap.downloadTotal).toBe(123_456);
    expect(snap.uploadTotal).toBe(78_900);
  });

  test("connection view exposes the client process name; null when absent", () => {
    const snap = ingestConnections(
      SERVER_ID,
      replyWith([
        { id: "p1", up: 0, down: 0, processPath: "C:\\Users\\me\\AppData\\chrome.exe" },
        { id: "p2", up: 0, down: 0, process: " curl.exe " },
        { id: "p3", up: 0, down: 0 },
      ]),
    );
    const byId = (id: string) => snap.connections.find((c) => c.id === id);
    // processPath wins, reduced to the bare file name
    expect(byId("p1")?.process).toBe("chrome.exe");
    // bare process names are trimmed
    expect(byId("p2")?.process).toBe("curl.exe");
    expect(byId("p3")?.process).toBeNull();
  });

  test("sweepLocalPollers starts a poller for the local server only", async () => {
    getDb()
      .insert(servers)
      .values({ id: "ssh-test", name: "ssh", type: "ssh", publicHost: "203.0.113.9" })
      .onConflictDoNothing()
      .run();
    // HYPE-111: the sweep starts a REAL polling loop whose lifecycle must
    // not leak past this test — in-flight ticks resumed after the stop used
    // to reschedule themselves, keeping ingesting fresh "local" snapshots
    // into other test files' windows (bun runs all files in one process).
    try {
      // sweep starts the local poller immediately; its fetcher returns a
      // reply so the snapshot exists after the first tick
      startLocalPollerSweep(10, async () => replyWith([{ id: "sw-1", up: 1, down: 1 }]));
      stopLocalPollerSweep(); // no periodic timer during tests
      await Bun.sleep(50);

      expect(liveSnapshot("local")?.connections.length).toBe(1);
      expect(liveSnapshot("ssh-test")).toBeNull();
    } finally {
      getDb().delete(servers).where(eq(servers.id, "ssh-test")).run();
      // HYPE-111: always stop the sweep-started poller so its loop cannot
      // leak into other test files' execution windows.
      stopPoller(SERVER_ID);
    }
  });

  test("local poller loop ingests snapshots via the direct-loopback path", async () => {
    stopPoller(SERVER_ID);
    startPoller(SERVER_ID, 10, async () => replyWith([{ id: "loop-1", up: 1, down: 2 }]));
    await Bun.sleep(50);
    expect(liveSnapshot(SERVER_ID)?.connections.length).toBe(1);
  });

  test("local poller records fetch errors instead of dying", async () => {
    stopPoller(SERVER_ID);
    startPoller(SERVER_ID, 10, async () => {
      throw new Error("connection refused");
    });
    await Bun.sleep(50);
    expect(pollStatus(SERVER_ID).lastPollError).toBe("connection refused");
  });

  // HYPE-111 regression: once stopPoller has run, an async tick that was
  // awaiting its fetcher must NOT resurrect the loop by rescheduling —
  // a leak here keeps ingesting snapshots into other test files' windows.
  test("stopPoller during an in-flight fetch prevents the loop from resurrecting", async () => {
    let releaseFetch: ((r: ClashConnectionsReply | null) => void) | null = null;
    const gate = new Promise<ClashConnectionsReply | null>((resolve) => {
      releaseFetch = resolve;
    });
    startPoller(SERVER_ID, 10, async () => {
      await gate;
      return replyWith([{ id: "stale-1", up: 1, down: 1 }]);
    });
    await Bun.sleep(10); // first tick is now awaiting the gated fetcher
    stopPoller(SERVER_ID); // stop while the fetch is in flight
    releaseFetch!(replyWith([{ id: "stale-1", up: 1, down: 1 }]));
    await Bun.sleep(50);

    expect(liveSnapshot(SERVER_ID)).toBeNull();
    // A restart must be a fresh loop, not a second concurrent one.
    let secondFetches = 0;
    startPoller(SERVER_ID, 10, async () => {
      secondFetches++;
      return replyWith([{ id: "stale-2", up: 1, down: 1 }]);
    });
    await Bun.sleep(50);
    expect(liveSnapshot(SERVER_ID)?.connections.length).toBe(1);
    const before = secondFetches;
    stopPoller(SERVER_ID);
    await Bun.sleep(50);
    // a resurrected 10ms loop would have fired several more fetches
    expect(secondFetches).toBe(before);
  });
});
