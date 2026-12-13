import { describe, test, expect, beforeAll } from "bun:test";
import { app, bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { devices } from "../src/db/schema";
import { resetDb } from "./helpers";
import { ingestConnections } from "../src/lib/live";

process.env.TOTORO_MASTER_KEY = "test-devices-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-data";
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
  resetDb();
  bootstrap();
  // seed a device via a fake ingest on the default local server
  ingestConnections("local", {
    downloadTotal: 0,
    uploadTotal: 0,
    connections: [
      {
        id: "seed-1",
        metadata: {
          network: "tcp",
          type: "text",
          sourceIP: "192.168.7.7",
          sourcePort: "50000",
          destinationIP: "1.2.3.4",
          destinationPort: "443",
        },
        upload: 10,
        download: 20,
        start: new Date().toISOString(),
        chains: ["proxy"],
        rule: "Match",
      },
    ],
  });
});

describe("devices API", () => {
  test("requires auth", async () => {
    const res = await app.request("http://localhost/api/devices");
    expect(res.status).toBe(401);
  });

  test("login then list devices (auto-registered by ingest)", async () => {
    await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    const res = await api("GET", "/api/devices?serverId=local");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.devices.length).toBe(1);
    expect(body.devices[0].ip).toBe("192.168.7.7");
    expect(body.devices[0].alias).toBeNull();
    expect(body.devices[0].activeConns).toBe(1);
  });

  test("patch alias & notes, persists and audits", async () => {
    const list = await (await api("GET", "/api/devices?serverId=local")).json();
    const id = list.devices[0].id as string;
    const res = await api("PATCH", `/api/devices/${id}`, { alias: "我的手机", notes: "客厅" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.device.alias).toBe("我的手机");

    const after = await (await api("GET", "/api/devices?serverId=local")).json();
    expect(after.devices[0].alias).toBe("我的手机");
    expect(after.devices[0].notes).toBe("客厅");

    // search by alias
    const search = await (await api("GET", "/api/devices?serverId=local&q=手机")).json();
    expect(search.devices.length).toBe(1);
  });

  test("patch validation rejects overlong alias", async () => {
    const list = await (await api("GET", "/api/devices?serverId=local")).json();
    const id = list.devices[0].id as string;
    const res = await api("PATCH", `/api/devices/${id}`, { alias: "x".repeat(65) });
    expect(res.status).toBe(400);
  });

  test("delete device removes the row; 404 afterwards", async () => {
    const list = await (await api("GET", "/api/devices?serverId=local")).json();
    const id = list.devices[0].id as string;
    const res = await api("DELETE", `/api/devices/${id}`);
    expect(res.status).toBe(200);
    const after = await (await api("GET", "/api/devices?serverId=local")).json();
    expect(after.devices.length).toBe(0);
    const gone = await api("DELETE", `/api/devices/${id}`);
    expect(gone.status).toBe(404);
  });

  test("live-connections endpoint returns envelope even without tunnel", async () => {
    const res = await api("GET", "/api/servers/local/live-connections");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.serverId).toBe("local");
    expect(body.snapshot).not.toBeNull();
    expect(body.tunnel).toBeNull(); // local server: no SSH tunnel object
  });

  test("tunnel endpoints reject non-ssh servers", async () => {
    const res = await api("POST", "/api/servers/local/tunnel/ensure");
    expect(res.status).toBe(400);
    const res2 = await api("GET", "/api/tunnels");
    expect(res2.status).toBe(200);
    const body = await res2.json();
    expect(Array.isArray(body.tunnels)).toBe(true);
  });

  test("kill-connection rejects non-ssh servers", async () => {
    const res = await api("DELETE", "/api/servers/local/clash/connections/abc");
    expect(res.status).toBe(400);
  });

  test("devices table cleaned up", () => {
    getDb().delete(devices).run();
  });
});
