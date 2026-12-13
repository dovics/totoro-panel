import { describe, test, expect, beforeAll } from "bun:test";
import { resetDb } from "./helpers";
import { bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { devices } from "../src/db/schema";
import {
  ingestConnections,
  liveSnapshot,
  pollStatus,
  recordPollError,
  stopPoller,
  type ClashConnectionsReply,
} from "../src/lib/live";

process.env.TOTORO_MASTER_KEY = "test-live-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-data";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";

const SERVER_ID = "local";

function replyWith(conns: Array<{ id: string; up: number; down: number; src?: string; host?: string }>): ClashConnectionsReply {
  const t = new Date().toISOString();
  return {
    downloadTotal: 0,
    uploadTotal: 0,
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
