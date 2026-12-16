import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { configState } from "../db/schema";
import { recordAudit } from "./audit";
import { getLocalEgress } from "./egress";
import { LOCAL_SERVER_ID } from "./local-instance";
import { applyLocal } from "../singbox/apply";
import { startLocal, statusLocal, markLocalStartedBy } from "../singbox/supervisor";
import { egressPortConflict } from "../singbox/egress";

/**
 * Auto-start of the panel-local egress proxy (HYPE-112).
 *
 * The local sing-box is a child process of the panel (see
 * singbox/supervisor.ts): a panel restart — docker restart, host reboot,
 * upgrade — silently takes the proxy down, and Docker's restart policy
 * only resurrects the panel, never the proxy. resumeLocalEgress() closes
 * that gap: after bootstrap the panel re-applies and starts the local
 * instance whenever persisted settings say it should be running.
 *
 * Never throws — the panel must boot fine when the resume fails (missing
 * sing-box binary, occupied port, undecryptable chain credential…); the
 * reason lands in config_state.last_error and the audit trail
 * (action `local-egress.autostart`, actor system), and surfaces through
 * the local-proxy status card.
 */

const ACTOR_SYSTEM = { id: "system", username: "system" } as const;

/** LastStart record surfaced through the status API + UI card. */
export type LocalEgressStartInfo = {
  startedBy: "auto" | "manual";
  startedAt: string | null;
  /** Human-readable resume failure (null = no resume attempted / ok). */
  resumeError: string | null;
  /** True when resume already ran in this panel process. */
  resumeDone: boolean;
};

const startInfo = new Map<string, LocalEgressStartInfo>();

export function localEgressStartInfo(): LocalEgressStartInfo {
  return (
    startInfo.get(LOCAL_SERVER_ID) ?? {
      startedBy: "manual",
      startedAt: null,
      resumeError: null,
      resumeDone: false,
    }
  );
}

/** Reset in-memory resume bookkeeping (test isolation). */
export function resetLocalEgressAutostart(): void {
  startInfo.delete(LOCAL_SERVER_ID);
}

/** Non-loopback listen host = the mixed inbound would leave the machine. */
export function isLoopbackListenHost(host: string): boolean {
  const h = (host || "127.0.0.1").trim().toLowerCase();
  if (h === "localhost" || h === "::1") return true;
  if (h === "127.0.0.1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

/** True when a mixed inbound without users would listen on this address. */
function mixedAuthConfigured(username: string, password: string): boolean {
  return !!(username || password);
}

function markStartInfo(patch: Partial<LocalEgressStartInfo>): void {
  const prev = startInfo.get(LOCAL_SERVER_ID) ?? {
    startedBy: "manual" as const,
    startedAt: null,
    resumeError: null,
    resumeDone: false,
  };
  startInfo.set(LOCAL_SERVER_ID, { ...prev, ...patch });
}

/**
 * Panel-boot resume: when persisted settings say the egress proxy was
 * enabled, re-apply and start the local sing-box so the proxy survives
 * panel/container restarts.
 *
 * Decision points (per HYPE-112):
 *  - `egress.autoStart=false` (or legacy missing field, which defaults to
 *    on) with `enabled=false` → do nothing.
 *  - A fresh deployment (no local_egress row) does NOT auto-enable: there
 *    is no chain target yet, so an enabled egress would silently degrade
 *    to direct — the bootstrap wizard + card prompt handle first-time
 *    setup instead.
 *  - Guardrail: a non-loopback listenHost WITHOUT mixed auth is never
 *    auto-started (an unauthenticated proxy must not silently re-expose
 *    itself after every reboot); the resume fails with a clear reason.
 */
export async function resumeLocalEgress(): Promise<void> {
  const cfg = getLocalEgress();
  // autoStart defaults to on — only an explicit false opts out (a legacy
  // record without the field keeps the HYPE-112 behaviour).
  const autoStart = cfg.autoStart !== false;
  if (!cfg.enabled || !autoStart) return;

  markStartInfo({ startedAt: new Date().toISOString(), resumeDone: true });

  const fail = async (error: string) => {
    markStartInfo({ resumeError: error });
    recordAudit({
      actor: ACTOR_SYSTEM,
      action: "local-egress.autostart",
      target: "local-egress",
      detail: `自动恢复失败：${error}`,
      ip: null,
    });
    // config_state.last_error is what the status card reads
    try {
      applyLocalFailure(LOCAL_SERVER_ID, error);
    } catch (e) {
      console.error("[autostart] failed to record resume error", e);
    }
  };

  // Guard everything: a resume failure (missing sing-box binary, bad
  // config, undecryptable credential…) must never take the panel down.
  try {
    await resumeInner(cfg, fail);
  } catch (e) {
    await fail((e as Error).message ?? String(e));
  }
}

/** The egress-mixed listen host/port of the last applied config, if any. */
function parseAppliedListen(configJson: unknown): { port: number | null; host: string | null } {
  try {
    const parsed = JSON.parse(String(configJson ?? ""));
    const mixed = (parsed.inbounds ?? []).find((i: { tag?: string }) => i.tag === "egress-mixed");
    return { port: mixed?.listen_port ?? null, host: mixed?.listen ?? null };
  } catch {
    return { port: null, host: null };
  }
}

async function resumeInner(
  cfg: ReturnType<typeof getLocalEgress>,
  fail: (error: string) => Promise<void>,
): Promise<void> {
  // Security guardrail: never re-expose an unauthenticated proxy on a
  // non-loopback address after an unattended restart.
  const loopback = isLoopbackListenHost(cfg.listenHost);
  const authed = mixedAuthConfigured(cfg.auth.username, cfg.auth.password);
  if (!loopback && !authed) {
    await fail(
      `自动启动已拒绝：监听地址 ${cfg.listenHost} 为非回环地址且未设置 mixed 认证，需先设置认证或改回 127.0.0.1（避免重启后意外对外暴露无认证代理）`,
    );
    return;
  }

  // Port guard: when the panel process comes back the old listener is gone,
  // so a held port means a foreign process took it — sing-box would start
  // and immediately die. Same exemption as the manual PUT route: when our
  // own managed sing-box is already listening on exactly this address (a
  // concurrent start won the race, or the instance survived), that is OUR
  // listener, not a conflict.
  const [stateRow] = getDb().select().from(configState).where(eq(configState.serverId, LOCAL_SERVER_ID)).all();
  const appliedListen = parseAppliedListen(stateRow?.configJson);
  const conflict = await egressPortConflict(cfg, {
    running: statusLocal(LOCAL_SERVER_ID).running,
    appliedPort: appliedListen.port,
    appliedHost: appliedListen.host,
  });
  if (conflict) {
    await fail(conflict);
    return;
  }

  // Re-apply (render → check → atomic write → restart) so config.json on
  // disk is guaranteed fresh and matches the persisted settings.
  const applied = await applyLocal(LOCAL_SERVER_ID, {
    kind: "apply",
    summary: "面板启动自动恢复本机代理",
    actor: ACTOR_SYSTEM,
  });
  if (!applied.ok) {
    await fail(`${applied.stage}: ${applied.error}`);
    return;
  }

  const started = await startLocal(LOCAL_SERVER_ID, "auto");
  if (!started.ok) {
    await fail(started.error ?? "sing-box 启动失败");
    return;
  }
  // The re-apply above restarted the process (tagged "manual" internally);
  // the surviving run belongs to the boot-resume — re-stamp it.
  markLocalStartedBy(LOCAL_SERVER_ID, "auto");
  markStartInfo({ startedBy: "auto", resumeError: null });
  recordAudit({
    actor: ACTOR_SYSTEM,
    action: "local-egress.autostart",
    target: "local-egress",
    detail: `面板启动自动恢复本机代理（${cfg.listenHost}:${cfg.port}）`,
    ip: null,
  });
}

/** Write a resume failure into config_state without touching the config file. */
function applyLocalFailure(serverId: string, error: string): void {
  const db = getDb();
  const now = new Date().toISOString();
  const row = { status: "failed", lastError: error, appliedAt: now };
  const updated = db
    .update(configState)
    .set(row)
    .where(eq(configState.serverId, serverId))
    .run();
  const existing = db
    .select({ serverId: configState.serverId })
    .from(configState)
    .where(eq(configState.serverId, serverId))
    .all();
  if (!existing.length) {
    db.insert(configState).values({ serverId, ...row }).run();
  }
}
