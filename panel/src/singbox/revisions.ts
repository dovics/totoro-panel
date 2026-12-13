import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { getDb } from "../db";
import { configRevisions } from "../db/schema";
import { encrypt, decrypt } from "../lib/crypto";
import { maskRenderedConfig } from "../lib/mask";

/**
 * Config revision snapshots. Every successful apply / rollback / import
 * stores the full rendered JSON with a monotonic per-server rev.
 *
 * Storage format: the REAL rendered JSON (secrets included, so rollback can
 * re-apply it) encrypted with AES-256-GCM under TOTORO_MASTER_KEY — same
 * protection level as proxy credentials. API responses only ever see the
 * masked form; the plaintext requires the audited reveal endpoint.
 * Rollback re-applies an old revision through the normal pipeline, which
 * snapshots the pre-rollback state first — so history is never rewritten.
 */

export type RevisionKind = "apply" | "rollback" | "import";

export function nextRev(serverId: string): number {
  const [row] = getDb()
    .select({ max: sql<number | null>`max(${configRevisions.rev})` })
    .from(configRevisions)
    .where(eq(configRevisions.serverId, serverId))
    .all();
  return (row?.max ?? 0) + 1;
}

export function snapshotRevision(input: {
  serverId: string;
  renderedJson: string;
  kind: RevisionKind;
  summary: string;
  panelUserId?: string | null;
  panelUsername?: string | null;
  rollbackToRev?: number | null;
}): number {
  const rev = nextRev(input.serverId);
  getDb()
    .insert(configRevisions)
    .values({
      id: randomUUID(),
      serverId: input.serverId,
      rev,
      configJson: encrypt(input.renderedJson),
      kind: input.kind,
      rollbackToRev: input.rollbackToRev ?? null,
      summary: input.summary,
      panelUserId: input.panelUserId ?? null,
      panelUsername: input.panelUsername ?? null,
      createdAt: new Date().toISOString(),
    })
    .run();
  return rev;
}

export function listRevisions(serverId: string, limit = 100) {
  return getDb()
    .select()
    .from(configRevisions)
    .where(eq(configRevisions.serverId, serverId))
    .orderBy(desc(configRevisions.rev))
    .limit(Math.min(Math.max(limit, 1), 200))
    .all();
}

export function getRevision(serverId: string, rev: number) {
  return getDb()
    .select()
    .from(configRevisions)
    .where(and(eq(configRevisions.serverId, serverId), eq(configRevisions.rev, rev)))
    .all()[0];
}

/** Decrypted raw JSON for the audited reveal endpoint / rollback pipeline. */
export function revisionPlainJson(serverId: string, rev: number): string | null {
  const row = getRevision(serverId, rev);
  if (!row) return null;
  try {
    return decrypt(row.configJson);
  } catch {
    return null;
  }
}

/** Masked JSON for list/detail API responses. */
export function revisionMaskedJson(serverId: string, rev: number): string | null {
  const plain = revisionPlainJson(serverId, rev);
  return plain === null ? null : maskRenderedConfig(plain);
}
