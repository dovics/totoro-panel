import { createHash, randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import type { Context } from "hono";

import { getDb } from "../db";
import { auditLogs, panelUsers, sessions } from "../db/schema";

/**
 * Audit trail helper. Every privileged action should record who / when /
 * what. Never include secrets in `detail` — mask first.
 */

export type AuditActor = { id: string; username: string } | null;

/** Extract the logged-in admin from the request (null for pre-auth events). */
export function actorFrom(c: Context): AuditActor {
  const token = c.get("sessionToken") as string | undefined;
  if (!token) return null;
  const hash = createHash("sha256").update(token).digest("hex");
  const row = getDb()
    .select({ userId: sessions.panelUserId })
    .from(sessions)
    .where(eq(sessions.token, hash))
    .all()[0];
  if (!row) return null;
  const [user] = getDb().select().from(panelUsers).where(eq(panelUsers.id, row.userId)).all();
  return user ? { id: user.id, username: user.username } : null;
}

export function recordAudit(input: {
  actor: AuditActor;
  action: string;
  target?: string | null;
  detail?: string | null;
  ip?: string | null;
}): void {
  try {
    getDb()
      .insert(auditLogs)
      .values({
        id: randomUUID(),
        panelUserId: input.actor?.id ?? null,
        panelUsername: input.actor?.username ?? null,
        action: input.action,
        target: input.target ?? null,
        detail: input.detail ?? null,
        ip: input.ip ?? null,
      })
      .run();
  } catch (e) {
    // Auditing must never break the request path; surface to server log.
    console.error("[audit] failed to record", input.action, e);
  }
}

export function listAudit(opts: { limit?: number; offset?: number; action?: string } = {}) {
  const db = getDb();
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);
  const base = db.select().from(auditLogs);
  const rows = opts.action
    ? base.where(eq(auditLogs.action, opts.action)).orderBy(desc(auditLogs.createdAt)).limit(limit).offset(offset).all()
    : base.orderBy(desc(auditLogs.createdAt)).limit(limit).offset(offset).all();
  return rows;
}
