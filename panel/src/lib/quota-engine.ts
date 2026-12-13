/**
 * Quota engine scheduler (stage 6, HYPE-87).
 *
 * Wraps lib/quota.ts's enforceQuotas() in a periodic loop (default every
 * 60s, aligned after the traffic sampler ticks) and exposes a hook so the
 * stats sampler can trigger a sweep right after new samples land. The
 * engine is started once from index.ts bootstrap; all errors are logged,
 * never thrown.
 */
import { enforceQuotas, type EnforcementResult } from "./quota";

const INTERVAL_MS = Number(process.env.TOTORO_QUOTA_INTERVAL_MS ?? 60_000);

let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let lastResult: EnforcementResult | null = null;
let lastRunAt: string | null = null;

async function sweep(): Promise<void> {
  if (running) return;
  running = true;
  try {
    lastResult = await enforceQuotas();
  } catch (e) {
    console.error("[quota-engine] sweep failed:", (e as Error).message);
  } finally {
    running = false;
    lastRunAt = new Date().toISOString();
  }
}

/** Start the periodic sweep loop (idempotent). */
export function startQuotaEngine(intervalMs = INTERVAL_MS): void {
  if (timer) return;
  timer = setInterval(() => void sweep(), intervalMs);
  console.log(`[quota-engine] started (interval ${intervalMs}ms)`);
}

/** Stop the loop (tests). */
export function stopQuotaEngine(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}

/** Trigger one sweep now (used by the stats sampler after ingesting). */
export function triggerQuotaSweep(): void {
  void sweep();
}

/** Last sweep outcome (for the API). */
export function quotaEngineStatus(): {
  lastRunAt: string | null;
  running: boolean;
  lastResult: EnforcementResult | null;
} {
  return { lastRunAt, running, lastResult };
}
