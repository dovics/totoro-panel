import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { app, bootstrap } from "../src/index";
import { resetDb } from "./helpers";
import { getDb } from "../src/db";
import { servers } from "../src/db/schema";
import { stopAllLocal } from "../src/singbox/supervisor";
import { ingestConnections, liveSnapshot, resetLiveStateForTests } from "../src/lib/live";
import type { ClashConnectionsReply } from "../src/lib/live";

process.env.TOTORO_MASTER_KEY = "test-locallive-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-locallive";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";
process.env.TOTORO_CONFIG_DIR = "./.tmp-test-locallive-configs";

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
  // HYPE-111: bun test runs every file in one process, and live.ts's
  // poller state is module-level. A poller left running by live.test.ts
  // keeps ingesting fresh "local" snapshots into THIS file's window and
  // flips the idle case's live=null assertion. Reset the shared state so
  // the idle case starts from a genuinely idle poller store.
  resetLiveStateForTests();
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

function connReply(): ClashConnectionsReply {
  const t = new Date().toISOString();
  return {
    downloadTotal: 0,
    uploadTotal: 0,
    memory: 0,
    connections: [
      {
        id: "c-locallive",
        metadata: {
          network: "tcp",
          type: "text",
          sourceIP: "192.168.1.50",
          sourcePort: "51000",
          destinationIP: "93.184.216.34",
          destinationPort: "443",
          host: "example.com",
        },
        upload: 1024,
        download: 4096,
        start: t,
        chains: ["proxy-a"],
        rule: "Match",
      },
    ],
  };
}

describe("local-live endpoint (dashboard local proxy card, HYPE-104)", () => {
  test("unauthenticated requests are rejected", async () => {
    const res = await app.request("http://localhost/api/local-live");
    expect(res.status).toBe(401);
  });

  test("login", async () => {
    const res = await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    expect(res.status).toBe(200);
  });

  test("idle instance: enabled=false, running=false, live=null, no error thrown", async () => {
    const res = await api("GET", "/api/local-live");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: Record<string, unknown>; live: unknown };
    expect(body.status.enabled).toBe(false);
    expect(body.status.running).toBe(false);
    expect(body.status.pid).toBeNull();
    expect(body.live).toBeNull();
  });

  test("dashboard-live omits the local instance (SSH-only overview, HYPE-107)", async () => {
    // seed one SSH server to prove ssh rows still flow through the endpoint
    const db = getDb();
    db.insert(servers).values({
      id: "srv-ssh",
      name: "SSH 服务器",
      type: "ssh",
      host: "203.0.113.10",
      publicHost: "203.0.113.10",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }).run();
    const res = await api("GET", "/api/dashboard-live");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { servers: Array<{ serverId: string; type: string; monitoring: boolean; activeConns: number }> };
    // the panel-managed local sing-box must not surface as a server row —
    // it lives on the dedicated 本机代理 card fed by /api/local-live
    expect(body.servers.some((s) => s.serverId === "local")).toBe(false);
    expect(body.servers.map((s) => s.serverId).sort()).toEqual(["srv-ssh"]);
    expect(body.servers[0]!.type).toBe("ssh");
    expect(body.servers[0]!.monitoring).toBe(false); // tunnel not connected in tests
    expect(body.servers[0]!.activeConns).toBe(0);
  });

  test("fresh snapshot is surfaced as live data", async () => {
    ingestConnections("local", connReply());
    const res = await api("GET", "/api/local-live");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: { running: boolean };
      live: { upBps: number; downBps: number; activeConns: number; onlineDevices: number } | null;
    };
    // supervisor still not running (no sing-box binary in tests), but the
    // fresh snapshot must be visible as live data
    expect(body.live).not.toBeNull();
    expect(body.live!.activeConns).toBe(1);
    expect(body.live!.onlineDevices).toBe(1);
    expect(typeof body.live!.upBps).toBe("number");
    expect(typeof body.live!.downBps).toBe("number");
  });

  test("stale snapshot is NOT surfaced (no fake live data after stop)", async () => {
    const snap = liveSnapshot("local");
    expect(snap).not.toBeNull();
    // age the snapshot beyond the freshness window
    const aged = new Date(Date.now() - 60_000).toISOString();
    (snap as { fetchedAt: string }).fetchedAt = aged;
    const res = await api("GET", "/api/local-live");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { live: unknown };
    expect(body.live).toBeNull();
  });
});
