import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { singBoxBin } from "./binary";
import { configDir } from "./apply";

/**
 * Local sing-box supervisor (stage 2 only). Manages the local instance as a
 * child process so the panel can run the full pipeline without a server.
 * Remote servers (stage 4) will go through SSH instead.
 */

const procs = new Map<string, ChildProcess>();

export type SupStatus = {
  running: boolean;
  pid?: number;
  startedAt?: string;
  lastError?: string;
  /** HYPE-112: "auto" = panel-boot resume, "manual" = user/UI action. */
  startedBy?: "auto" | "manual";
};

const meta = new Map<
  string,
  { startedAt: string; lastError?: string; /** HYPE-112: who brought the instance up. */ startedBy: "auto" | "manual" }
>();

function configPath(serverId: string): string {
  return path.join(configDir(serverId), "config.json");
}

/**
 * Start the managed local sing-box. `startedBy` (HYPE-112) records whether
 * the boot-resume path ("auto") or a user action ("manual", default)
 * brought the instance up; it is surfaced through the status API + card.
 */
export async function startLocal(
  serverId: string,
  startedBy: "auto" | "manual" = "manual",
): Promise<SupStatus & { ok: boolean; error?: string }> {
  if (procs.get(serverId)) return { ok: true, running: true, ...meta.get(serverId) };
  try {
    const proc = spawn(singBoxBin(), ["run", "-c", configPath(serverId)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stdout?.on("data", (d) => {
      if (process.env.TOTORO_DEBUG_SINGBOX) console.error(`[sing-box:${serverId}]`, String(d).trim());
    });
    proc.on("exit", (code) => {
      meta.set(serverId, {
        ...(meta.get(serverId) ?? {}),
        lastError: code ? `sing-box exited with code ${code}` : undefined,
      } as any);
      procs.delete(serverId);
    });
    proc.stderr?.on("data", (d) => {
      if (process.env.TOTORO_DEBUG_SINGBOX) console.error(`[sing-box:${serverId}]`, String(d).trim());
      const text = String(d);
      if (/ERROR|FATAL/.test(text)) {
        meta.set(serverId, { ...(meta.get(serverId) ?? {}), lastError: text.trim() } as any);
      }
    });
    procs.set(serverId, proc);
    meta.set(serverId, { startedAt: new Date().toISOString(), startedBy });
    // give it a moment to fail fast on bad config
    await new Promise((r) => setTimeout(r, 600));
    if (!procs.has(serverId)) {
      const lastError = meta.get(serverId)?.lastError;
      return { ok: false, running: false, error: lastError ?? "sing-box 退出" };
    }
    return { ok: true, running: true, ...meta.get(serverId) };
  } catch (e) {
    return { ok: false, running: false, error: (e as Error).message };
  }
}

export function stopLocal(serverId: string): SupStatus {
  const proc = procs.get(serverId);
  if (proc) {
    proc.kill();
    procs.delete(serverId);
  }
  return { running: false };
}

/** Kill every supervised local instance (used by tests to avoid orphaned port binds). */
export function stopAllLocal(): void {
  for (const [, proc] of procs) {
    try {
      proc.kill();
    } catch {
      /* already gone */
    }
  }
  procs.clear();
}

/**
 * HYPE-112: correct the startedBy attribution of a live run — the resume
 * path re-applies (whose internal restart would tag "manual") and then
 * starts, so it stamps the surviving run as "auto" afterwards.
 */
export function markLocalStartedBy(serverId: string, startedBy: "auto" | "manual"): void {
  const m = meta.get(serverId);
  if (m) meta.set(serverId, { ...m, startedBy });
}

export async function restartLocal(
  serverId: string,
  startedBy: "auto" | "manual" = "manual",
): Promise<SupStatus & { ok: boolean; error?: string }> {
  stopLocal(serverId);
  await new Promise((r) => setTimeout(r, 300));
  return startLocal(serverId, startedBy);
}

export function statusLocal(serverId: string): SupStatus {
  const proc = procs.get(serverId);
  if (!proc) return { running: false, ...(meta.get(serverId) ?? {}) };
  return { running: true, pid: proc.pid, ...(meta.get(serverId) ?? {}) };
}
