/**
 * Quota enforcement (stage 6, HYPE-87).
 *
 * After each traffic sample the engine evaluates every active proxy user:
 *   - quota exceeded (bytes used in the current quota period >= quotaBytes)
 *   - account expired (expiresAt in the past)
 * -> the user is disabled (users.enabled=false), the transition is logged
 *    in quota_events, and the affected servers' sing-box configs are
 *    re-applied so the core stops routing their traffic.
 *
 * Lifting the block is explicit: POST /api/users/:id/unblock clears the
 * quota usage baseline (quota period restarts now) and re-enables; the
 * next config apply restores forwarding.
 *
 * Quota period accounting: quota_reset='daily' counts samples from
 * 00:00 UTC today, 'monthly' from the 1st of the current UTC month,
 * 'none'/'fixed' from the user's creation date.
 */
import { getDb } from "../db";
import { users, inbounds, userInbound, trafficSamples, quotaEvents, servers } from "../db/schema";
import { and, eq, gte } from "drizzle-orm";
import { isExpired } from "../singbox/render";
import { applyLocal } from "../singbox/apply";
import { remoteDeploy } from "../singbox/remote-deploy";

export type QuotaUsage = {
  usedBytes: number;
  upBytes: number;
  downBytes: number;
  quotaBytes: number;
  /** seconds remaining in the current period at evaluation time */
  periodStart: string;
  periodEnd: string;
  exceeded: boolean;
};

function periodBounds(user: { quotaReset: string; createdAt: string }): { start: string; end: string } {
  const now = new Date();
  if (user.quotaReset === "daily") {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const end = new Date(start.getTime() + 86_400_000);
    return { start: start.toISOString(), end: end.toISOString() };
  }
  if (user.quotaReset === "monthly") {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    return { start: start.toISOString(), end: end.toISOString() };
  }
  // 'none': lifetime usage since creation. Samples are bucketed by
  // UTC hour (hour_start), so floor the baseline to the hour — otherwise
  // a user created mid-hour would silently exclude that hour's sample.
  const base = user.createdAt || "1970-01-01T00:00:00Z";
  const d = new Date(base);
  const start = Number.isNaN(d.getTime())
    ? base
    : new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours())).toISOString();
  return { start, end: "9999-12-31T23:59:59Z" };
}

/** Traffic used by one user inside the current quota period. */
export function quotaUsage(user: {
  id: string;
  quotaBytes: number;
  quotaReset: string;
  createdAt: string;
}): QuotaUsage {
  const { start, end } = periodBounds(user);
  const rows = getDb()
    .select({
      up: trafficSamples.upBytes,
      down: trafficSamples.downBytes,
    })
    .from(trafficSamples)
    .where(and(eq(trafficSamples.userId, user.id), gte(trafficSamples.hourStart, start)))
    .all();
  let up = 0;
  let down = 0;
  for (const r of rows) {
    up += r.up;
    down += r.down;
  }
  const used = up + down;
  return {
    usedBytes: used,
    upBytes: up,
    downBytes: down,
    quotaBytes: user.quotaBytes,
    periodStart: start,
    periodEnd: end,
    exceeded: user.quotaBytes > 0 && used >= user.quotaBytes,
  };
}

/** Servers that currently render this user into their config. */
function serversForUser(userId: string): string[] {
  const db = getDb();
  const membershipInboundIds = new Set(
    db.select().from(userInbound).all().filter((l) => l.userId === userId).map((l) => l.inboundId),
  );
  return [...new Set(
    db.select().from(inbounds).all().filter((i) => membershipInboundIds.has(i.id)).map((i) => i.serverId),
  )];
}

async function reapplyServers(serverIds: string[]): Promise<{ ok: number; failed: string[] }> {
  const db = getDb();
  let ok = 0;
  const failed: string[] = [];
  for (const serverId of serverIds) {
    const [srv] = db.select().from(servers).where(eq(servers.id, serverId)).all();
    if (!srv) continue;
    try {
      if (srv.type === "ssh") {
        const r = await remoteDeploy(srv);
        if (r.ok) ok += 1;
        else failed.push(`${serverId}: ${r.error ?? "unknown"}`);
      } else {
        const r = await applyLocal(serverId, {
          kind: "apply",
          summary: "配额状态变更，自动重新下发配置",
          actor: { id: "system", username: "quota-engine" },
        });
        if (r.ok) ok += 1;
        else failed.push(`${serverId}: ${r.error ?? "unknown"}`);
      }
    } catch (e) {
      failed.push(`${serverId}: ${(e as Error).message}`);
    }
  }
  return { ok, failed };
}

export type EnforcementResult = {
  checked: number;
  disabled: string[];
  restored: string[];
  errors: string[];
};

/**
 * Evaluate all users; disable the over-quota / expired ones (auto mode).
 * Called after each sampler tick and on a periodic timer.
 */
export async function enforceQuotas(): Promise< EnforcementResult > {
  const db = getDb();
  const result: EnforcementResult = { checked: 0, disabled: [], restored: [], errors: [] };
  const all = db.select().from(users).all();
  for (const user of all) {
    if (!user.enabled) continue;
    result.checked += 1;
    const usage = quotaUsage(user);
    const expired = isExpired(user);
    if (!usage.exceeded && !expired) continue;

    const reason = expired
      ? `账号已到期（${user.expiresAt}）`
      : `超过${user.quotaReset === "daily" ? "日" : user.quotaReset === "monthly" ? "月" : ""}配额 ${fmtBytes(user.quotaBytes)}（已用 ${fmtBytes(usage.usedBytes)}）`;
    db.update(users)
      .set({ enabled: false, updatedAt: new Date().toISOString() })
      .where(eq(users.id, user.id))
      .run();
    db.insert(quotaEvents)
      .values({ id: crypto.randomUUID(), userId: user.id, event: "disabled", reason })
      .run();
    result.disabled.push(user.username);
    const reapply = await reapplyServers(serversForUser(user.id));
    for (const e of reapply.failed) result.errors.push(`${user.username}: ${e}`);
  }
  return result;
}

/** Manual unblock: re-enable + restart the quota window now. */
export async function unblockUser(userId: string): Promise<{ ok: boolean; error?: string }> {
  const db = getDb();
  const [user] = db.select().from(users).where(eq(users.id, userId)).all();
  if (!user) return { ok: false, error: "用户不存在" };
  db.update(users)
    .set({ enabled: true, updatedAt: new Date().toISOString() })
    .where(eq(users.id, userId))
    .run();
  db.insert(quotaEvents)
    .values({ id: crypto.randomUUID(), userId, event: "restored", reason: "手动解除禁用，配额周期重新计算" })
    .run();
  // quota periods that count "since creation" need a fresh baseline:
  // bump createdAt so lifetime usage restarts from zero
  if (user.quotaReset === "none") {
    db.update(users)
      .set({ createdAt: new Date().toISOString() })
      .where(eq(users.id, userId))
      .run();
  }
  const reapply = await reapplyServers(serversForUser(userId));
  if (reapply.failed.length) return { ok: false, error: reapply.failed.join("；") };
  return { ok: true };
}

export function fmtBytes(n: number): string {
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(1)} GB`;
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MB`;
  if (n >= 1 << 10) return `${(n / (1 << 10)).toFixed(1)} KB`;
  return `${n} B`;
}

/** Quota event history for one user (newest first). */
export function quotaHistory(userId: string, limit = 20) {
  return getDb()
    .select()
    .from(quotaEvents)
    .where(eq(quotaEvents.userId, userId))
    .all()
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, limit);
}

export const __internals = { periodBounds };
