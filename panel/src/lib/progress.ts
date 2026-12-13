/**
 * Server bootstrap progress (HYPE-97 follow-up): the wizard endpoint used
 * to run as one blocking POST and the UI showed nothing but "执行中" until
 * the whole pipeline resolved. This module adds a durable in-memory
 * progress registry keyed by serverId:
 *
 *  - bootstrapServer's existing `onStep` callback feeds every sub-step
 *    (inbound/user/install/deploy) into the registry as it happens;
 *  - every completed step is persisted to the audit log (survives a panel
 *    restart, so progress can be reconstructed after a crash);
 *  - a polling endpoint (`GET /servers/:id/bootstrap-progress`) reports the
 *    current step list, the running flag and the terminal state, and the
 *    wizard polls it ~1.5s while running.
 *
 * Only one bootstrap runs per server at a time (starting a second one is
 * rejected while the first is still in flight).
 */

import { getDb } from "../db";
import { auditLogs } from "../db/schema";
import { eq, and, desc, like } from "drizzle-orm";
import type { BootstrapStep } from "../singbox/bootstrap";
export type ProgressStep = {
  step: string;
  ok: boolean;
  detail: string;
  at: string;
};

export type BootstrapProgress = {
  serverId: string;
  /** running | done | error — error means a step failed and the run stopped. */
  status: "running" | "done" | "error";
  startedAt: string;
  finishedAt: string | null;
  /** Human message for the terminal state (final detail / error). */
  message: string | null;
  steps: ProgressStep[];
};

type Running = {
  serverId: string;
  startedAt: string;
  steps: ProgressStep[];
};

/** serverId -> in-flight bootstrap. */
const running = new Map<string, Running>();
/** serverId -> last finished run (kept until the next start). */
const finished = new Map<string, BootstrapProgress>();

export function isBootstrapping(serverId: string): boolean {
  return running.has(serverId);
}

/** Start tracking a bootstrap run; returns false when one is already running. */
export function startBootstrap(serverId: string): boolean {
  if (running.has(serverId)) return false;
  running.set(serverId, {
    serverId,
    startedAt: new Date().toISOString(),
    steps: [],
  });
  return true;
}

/** Record one step (called from bootstrapServer's onStep callback). */
export function recordBootstrapStep(serverId: string, step: BootstrapStep): void {
  const entry: ProgressStep = {
    step: step.step,
    ok: step.ok,
    detail: step.detail,
    at: new Date().toISOString(),
  };
  const live = running.get(serverId);
  if (live) live.steps.push(entry);
  else {
    // onStep fires before the route had a chance to register (shouldn't
    // happen, but keep progress monotonic anyway)
    startBootstrap(serverId);
    running.get(serverId)?.steps.push(entry);
  }
}

/** Mark the run terminal. `error` present => status error. */
export function finishBootstrap(serverId: string, error?: string): void {
  const live = running.get(serverId);
  if (!live) return;
  running.delete(serverId);
  const last = live.steps[live.steps.length - 1];
  const failed = typeof error === "string" && error.length > 0;
  const result: BootstrapProgress = {
    serverId,
    status: failed ? "error" : "done",
    startedAt: live.startedAt,
    finishedAt: new Date().toISOString(),
    message: failed ? error : (last?.detail ?? null),
    steps: live.steps,
  };
  finished.set(serverId, result);
}

/**
 * Progress view for the UI: prefer the in-memory snapshot; when nothing is
 * running and nothing finished in this process lifetime, rebuild from the
 * audit trail (server.bootstrap + server.bootstrap.<step> entries) so a
 * restarted panel still shows what happened.
 */
export function bootstrapProgress(serverId: string): BootstrapProgress | null {
  const live = running.get(serverId);
  if (live) {
    const last = live.steps[live.steps.length - 1];
    return {
      serverId,
      status: "running",
      startedAt: live.startedAt,
      finishedAt: null,
      message: null,
      steps: live.steps,
    };
  }
  const done = finished.get(serverId);
  if (done) return done;
  return fromAudit(serverId);
}

/** Rebuild a terminal progress view from the audit log (best effort). */
function fromAudit(serverId: string): BootstrapProgress | null {
  const rows = getDb()
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.target, `server:${serverId}`), like(auditLogs.action, "server.bootstrap%")))
    .orderBy(desc(auditLogs.createdAt))
    .limit(200)
    .all();
  if (rows.length === 0) return null;
  // newest first -> walk back to the most recent terminal marker
  const terminal = rows.find((r) => r.action === "server.bootstrap" && /完成|失败|alreadyBootstrapped/.test(r.detail ?? ""));
  if (!terminal) return null;
  const cut = rows.findIndex((r) => r.id === terminal.id);
  const scoped = rows.slice(0, cut + 1).reverse(); // chronological, up to terminal
  const steps: ProgressStep[] = scoped
    .filter((r) => r.action.startsWith("server.bootstrap."))
    .map((r) => ({
      step: r.action.slice("server.bootstrap.".length),
      ok: (r.detail ?? "").startsWith("✓"),
      detail: (r.detail ?? "").replace(/^[✓✗] /, ""),
      at: r.createdAt,
    }));
  const error = terminal.detail?.startsWith("接入向导失败") ? terminal.detail.replace(/^接入向导失败：/, "") : null;
  return {
    serverId,
    status: error ? "error" : "done",
    startedAt: scoped[0]?.createdAt ?? terminal.createdAt,
    finishedAt: terminal.createdAt,
    message: error ?? terminal.detail ?? null,
    steps,
  };
}

