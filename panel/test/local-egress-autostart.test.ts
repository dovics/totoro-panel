import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { app, bootstrap } from "../src/index";
import { getDb } from "../src/db";
import { resetDb } from "./helpers";
import { auditLogs, configState, servers, inbounds, userInbound, users } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { encrypt } from "../src/lib/crypto";
import { getLocalEgress, saveLocalEgress } from "../src/lib/egress";
import { stopAllLocal, statusLocal } from "../src/singbox/supervisor";
import { singBoxBin } from "../src/singbox/binary";
import {
  resumeLocalEgress,
  localEgressStartInfo,
  resetLocalEgressAutostart,
} from "../src/lib/local-egress-autostart";
import { newId } from "../src/lib/auth";

process.env.TOTORO_MASTER_KEY = "test-autostart-key";
process.env.TOTORO_DATA_DIR = "./.tmp-test-autostart";
process.env.TOTORO_ADMIN_PASSWORD = "admin123";
process.env.TOTORO_CONFIG_DIR = "./.tmp-test-autostart-configs";

const hasSingbox = (() => {
  try {
    singBoxBin();
    return true;
  } catch {
    return false;
  }
})();

/**
 * A fake sing-box for the resume path (HYPE-112 acceptance: no real
 * binary required). `check` exits 0 so the apply pipeline passes; `run`
 * stays alive so the supervisor's liveness probe succeeds. Windows needs
 * a .cmd (spawnable without a shell), everywhere else a +x shell script.
 */
function writeStubSingbox(dir: string): string {
  mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    const p = path.join(dir, "stub-singbox.cmd");
    writeFileSync(
      p,
      '@echo off\r\nif /i "%~1"=="check" exit /b 0\r\nif /i "%~1"=="run" (\r\n  ping -n 31 127.0.0.1 >nul\r\n  exit /b 0\r\n)\r\nexit /b 1\r\n',
    );
    return p;
  }
  const p = path.join(dir, "stub-singbox");
  writeFileSync(
    p,
    '#!/bin/sh\nif [ "$1" = "check" ]; then exit 0; fi\nif [ "$1" = "run" ]; then sleep 60; exit 0; fi\nexit 1\n',
  );
  chmodSync(p, 0o755);
  return p;
}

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

/** Seed one ssh server + enabled vless inbound + a member credential (idempotent). */
function seedChainTarget() {
  const db = getDb();
  // CI runs the binary-dependent suites with a real sing-box, so both the
  // stub-binary and the happy-path tests execute seedChainTarget() in one
  // process — the fixed ids make a second insert hit the PK constraint.
  const seeded = db.select().from(servers).where(eq(servers.id, "srv-auto")).all();
  if (seeded.length) return;
  db.insert(servers)
    .values({
      id: "srv-auto",
      name: "auto-srv",
      type: "ssh",
      publicHost: "203.0.113.10",
      host: "auto-srv",
      port: 22,
      username: "root",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .run();
  db.insert(inbounds)
    .values({
      id: "inb-auto",
      serverId: "srv-auto",
      tag: "auto-vless",
      type: "vless",
      listen: "::",
      listenPort: 18443,
      enabled: true,
      config: {
        serverName: "www.microsoft.com",
        realityPrivateKey: "COS7bOUibsBicSI-2CLtujWlleCerdMthZrCB9bPvkw",
        realityPublicKey: "wLnOGH1jsXus8ocqHy0vtVa7BY18Hj96_tPkGCY8kiI",
        shortIds: ["abcd1234"],
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .run();
  const userId = newId();
  db.insert(users)
    .values({
      id: userId,
      username: "auto-user",
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .run();
  db.insert(userInbound)
    .values({
      userId,
      inboundId: "inb-auto",
      credential: encrypt(JSON.stringify({ uuid: "11111111-2222-3333-4444-555555555555" })),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .run();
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

describe("local egress autostart (HYPE-112)", () => {
  test("fresh deployment (no local_egress row) does not auto-enable", async () => {
    await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    const before = getDb().select().from(auditLogs).all().length;
    await resumeLocalEgress();
    expect(statusLocal("local").running).toBe(false);
    const audits = getDb().select().from(auditLogs).all();
    expect(audits.slice(before).some((a) => a.action === "local-egress.autostart")).toBe(false);
    expect(getDb().select().from(configState).where(eq(configState.serverId, "local")).all()).toHaveLength(0);
  });

  test("enabled=false never starts anything", async () => {
    await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    saveLocalEgress({ ...getLocalEgress(), enabled: false, autoStart: true });
    await resumeLocalEgress();
    expect(statusLocal("local").running).toBe(false);
    expect(localEgressStartInfo().resumeDone).toBe(false);
  });

  test("autoStart=off: panel boot does not resume an enabled egress", async () => {
    await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    saveLocalEgress({ ...getLocalEgress(), enabled: true, autoStart: false });
    const before = getDb().select().from(auditLogs).all().length;
    await resumeLocalEgress();
    expect(statusLocal("local").running).toBe(false);
    expect(getDb().select().from(auditLogs).all().slice(before)).toHaveLength(0);
    expect(localEgressStartInfo().resumeDone).toBe(false);
  });

  test("autoStart defaults to on for legacy settings without the field", () => {
    const legacy = { ...getLocalEgress(), autoStart: true };
    delete (legacy as Partial<typeof legacy>).autoStart;
    saveLocalEgress(legacy as never);
    // parseLocalEgress must fill it back in as on (HYPE-112 default)
    expect(getLocalEgress().autoStart).toBe(true);
  });

  test("stub-binary resume: non-loopback listen without mixed auth still auto-starts (guardrail removed)", async () => {
    await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    seedChainTarget();
    const prev = process.env.TOTORO_SINGBOX_BIN;
    const stub = writeStubSingbox("./.tmp-test-autostart/stub-bin-open");
    process.env.TOTORO_SINGBOX_BIN = stub;
    resetLocalEgressAutostart();
    try {
      saveLocalEgress({
        ...getLocalEgress(),
        enabled: true,
        autoStart: true,
        listenHost: "0.0.0.0",
        port: 2091,
        auth: { username: "", password: "" },
        chainServerId: "srv-auto",
        chainInboundId: "inb-auto",
      });
      await resumeLocalEgress();
      const sup = statusLocal("local");
      expect(sup.running).toBe(true);
      expect(sup.startedBy).toBe("auto");
      const info = localEgressStartInfo();
      expect(info.startedBy).toBe("auto");
      expect(info.resumeError).toBeNull();
      const [state] = getDb().select().from(configState).where(eq(configState.serverId, "local")).all();
      expect(state?.status).toBe("ok");
      const applied = JSON.parse(String(state?.configJson ?? ""));
      const mixed = (applied.inbounds ?? []).find((i: { tag?: string }) => i.tag === "egress-mixed");
      expect(mixed?.listen).toBe("0.0.0.0");
      expect(mixed?.listen_port).toBe(2091);
      const audits = getDb().select().from(auditLogs).all();
      expect(
        audits.some((a) => a.action === "local-egress.autostart" && a.detail?.includes("自动恢复本机代理")),
      ).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.TOTORO_SINGBOX_BIN;
      else process.env.TOTORO_SINGBOX_BIN = prev;
      stopAllLocal();
    }
  });

  test("resume surfaces a missing sing-box binary as a failed autostart (no crash)", async () => {
    if (hasSingbox) return; // only meaningful when no binary is resolvable
    saveLocalEgress({
      ...getLocalEgress(),
      enabled: true,
      autoStart: true,
      listenHost: "127.0.0.1",
      port: 2088,
    });
    const before = getDb().select().from(auditLogs).all().length;
    await resumeLocalEgress();
    const entry = getDb()
      .select()
      .from(auditLogs)
      .all()
      .slice(before)
      .find((a) => a.action === "local-egress.autostart");
    expect(entry).toBeTruthy();
    expect(entry!.detail).toContain("自动恢复失败");
    const [state] = getDb().select().from(configState).where(eq(configState.serverId, "local")).all();
    expect(state?.status).toBe("failed");
    expect(statusLocal("local").running).toBe(false);
  });

  test("stub-binary resume: apply + start succeed end-to-end, startedBy=auto", async () => {
    await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    seedChainTarget();
    const prev = process.env.TOTORO_SINGBOX_BIN;
    const stub = writeStubSingbox("./.tmp-test-autostart/stub-bin");
    process.env.TOTORO_SINGBOX_BIN = stub;
    resetLocalEgressAutostart();
    try {
      saveLocalEgress({
        ...getLocalEgress(),
        enabled: true,
        autoStart: true,
        listenHost: "127.0.0.1",
        port: 2090,
        chainServerId: "srv-auto",
        chainInboundId: "inb-auto",
      });
      await resumeLocalEgress();
      const sup = statusLocal("local");
      expect(sup.running).toBe(true);
      expect(sup.startedBy).toBe("auto");
      const info = localEgressStartInfo();
      expect(info.startedBy).toBe("auto");
      expect(info.resumeError).toBeNull();
      const [state] = getDb().select().from(configState).where(eq(configState.serverId, "local")).all();
      expect(state?.status).toBe("ok");
      expect(String(state?.configJson)).toContain("egress-mixed");
      const audits = getDb().select().from(auditLogs).all();
      expect(
        audits.some((a) => a.action === "local-egress.autostart" && a.detail?.includes("自动恢复本机代理")),
      ).toBe(true);
      const res = await api("GET", "/api/local-egress/status");
      const body = (await res.json()) as { startedBy: string; resumeError: string | null; running: boolean };
      expect(body.startedBy).toBe("auto");
      expect(body.resumeError).toBeNull();
      expect(body.running).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.TOTORO_SINGBOX_BIN;
      else process.env.TOTORO_SINGBOX_BIN = prev;
      stopAllLocal();
    }
  });

  test("status exposes startedBy / resumeError", async () => {
    resetLocalEgressAutostart(); // isolate from other suites in this process
    // module-level default (nothing resumed yet in this process) is manual
    expect(localEgressStartInfo().startedBy).toBe("manual");
    const res = await api("GET", "/api/local-egress/status");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect("startedBy" in body).toBe(true);
    expect("resumeError" in body).toBe(true);
    // supervisor meta may legitimately retain "auto" from an earlier resume
    // in this process; both values are valid here
    expect(["auto", "manual"]).toContain(body.startedBy);
  });

  test("auto resume happy path (only with a real sing-box binary)", async () => {
    if (!hasSingbox) return; // binary-dependent: skipped like other suites
    await api("POST", "/api/auth/login", { username: "admin", password: "admin123" });
    seedChainTarget();
    saveLocalEgress({
      ...getLocalEgress(),
      enabled: true,
      autoStart: true,
      listenHost: "127.0.0.1",
      port: 2089,
      chainServerId: "srv-auto",
      chainInboundId: "inb-auto",
    });
    resetLocalEgressAutostart();
    try {
      await resumeLocalEgress();
      const sup = statusLocal("local");
      expect(sup.running).toBe(true);
      expect(sup.startedBy).toBe("auto");
      const info = localEgressStartInfo();
      expect(info.startedBy).toBe("auto");
      expect(info.resumeError).toBeNull();
      const [state] = getDb().select().from(configState).where(eq(configState.serverId, "local")).all();
      expect(state?.status).toBe("ok");
      expect(String(state?.configJson)).toContain("egress-mixed");
      const audits = getDb().select().from(auditLogs).all();
      expect(audits.some((a) => a.action === "local-egress.autostart" && a.detail?.includes("自动恢复"))).toBe(true);
      const res = await api("GET", "/api/local-egress/status");
      const body = (await res.json()) as { startedBy: string; resumeError: string | null };
      expect(body.startedBy).toBe("auto");
      expect(body.resumeError).toBeNull();
    } finally {
      stopAllLocal();
    }
  });

  test("resume honours a degraded chain (still starts, direct fallback)", async () => {
    if (!hasSingbox) return; // binary-dependent: skipped like other suites
    saveLocalEgress({
      ...getLocalEgress(),
      // own port: the happy-path test above just killed an instance on 2089,
      // and on Windows the kill lands asynchronously — a fresh port keeps
      // this case out of that release race
      port: 2092,
      chainServerId: null,
      chainInboundId: null,
    });
    resetLocalEgressAutostart();
    await resumeLocalEgress();
    expect(statusLocal("local").running).toBe(true);
    expect(localEgressStartInfo().resumeError).toBeNull();
  });
});
