/**
 * Day-rotated rolling log files (stage 7, HYPE-88).
 *
 * Each server's realtime log stream is appended into
 *   data/logs/<serverId>.<YYYY-MM-DD>.log     (one file per UTC day)
 * with retention pruning (default 7 days, TOTORO_LOG_RETENTION_DAYS).
 *
 * Every entry is also persisted into the `server_logs` SQLite table
 * (indexed by server + time + level), which is what the history/search
 * API reads — SQL gives us level filtering, keyword LIKE and time-range
 * queries well inside the <1s / 10k-row acceptance budget, while the
 * rolling files remain the durable, grep-able, human-readable artifact.
 */
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, appendFileSync } from "node:fs";
import path from "node:path";
import { getDb } from "../db";
import { serverLogs, servers, settings } from "../db/schema";
import { and, desc, eq, gt, gte, inArray, like, lt, lte, sql } from "drizzle-orm";
import { LOCAL_SERVER_ID } from "./local-instance";

export type LogEntry = {
  ts: string;
  level: string;
  proxy: string;
  payload: string;
};

export type StoredLog = LogEntry & { id: number };

/** Default retention in days (overridable via TOTORO_LOG_RETENTION_DAYS). */
export const LOG_RETENTION_DAYS = Math.max(1, Number(process.env.TOTORO_LOG_RETENTION_DAYS ?? 7));
/** Cap a single query page. */
export const LOG_PAGE_LIMIT = 1000;

export function logDir(): string {
  const dir = path.resolve(
    process.env.TOTORO_LOG_DIR ?? path.join(process.env.TOTORO_DATA_DIR ?? "./data", "logs"),
  );
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

function dayFileName(serverId: string, day: string): string {
  return path.join(logDir(), `${serverId}.${day}.log`);
}

/** Active (today, UTC) file for a server. */
export function activeLogFile(serverId: string): string {
  return dayFileName(serverId, new Date().toISOString().slice(0, 10));
}

/** Append one entry: rolling file + SQLite row. Returns the stored row id. */
export function appendLog(serverId: string, entry: LogEntry): number {
  const day = entry.ts.slice(0, 10);
  try {
    appendFileSync(dayFileName(serverId, day), `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // file append must never break the realtime path; SQL row still lands
  }
  const result = getDb()
    .insert(serverLogs)
    .values({ serverId, ts: entry.ts, day, level: entry.level, proxy: entry.proxy, payload: entry.payload })
    .run();
  return Number((result as unknown as { lastInsertRowid: number | bigint }).lastInsertRowid);
}

/** Prune SQL rows and rolled files older than the retention window. */
export function pruneLogs(retentionDays = LOG_RETENTION_DAYS): { rows: number; files: number } {
  const cutoffIso = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
  const del = getDb().delete(serverLogs).where(lt(serverLogs.ts, cutoffIso)).run();
  const rows = (del as unknown as { changes: number }).changes ?? 0;
  let files = 0;
  try {
    for (const name of readdirSync(logDir())) {
      const m = /^.+\.(\d{4}-\d{2}-\d{2})\.log$/.exec(name);
      if (m?.[1] && m[1] < cutoffIso.slice(0, 10)) {
        try {
          unlinkSync(path.join(logDir(), name));
          files += 1;
        } catch {
          /* already gone */
        }
      }
    }
  } catch {
    /* no dir yet */
  }
  return { rows, files };
}

export type LogQuery = {
  serverId: string;
  level?: string[];
  q?: string;
  from?: string;
  to?: string;
  limit?: number;
  /** Pagination cursor: return entries strictly older than this id. */
  beforeId?: number;
};

export type LogPage = {
  items: StoredLog[];
  total: number;
  hasMore: boolean;
  nextBeforeId: number | null;
};

function whereOf(query: LogQuery) {
  const conds = [eq(serverLogs.serverId, query.serverId)];
  if (query.level?.length) conds.push(inArray(serverLogs.level, query.level));
  if (query.q) conds.push(like(serverLogs.payload, `%${query.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`));
  if (query.from) conds.push(gte(serverLogs.ts, query.from));
  if (query.to) conds.push(lte(serverLogs.ts, query.to));
  if (query.beforeId) conds.push(lt(serverLogs.id, query.beforeId));
  return and(...conds);
}

function toEntry(row: typeof serverLogs.$inferSelect): StoredLog {
  return { id: row.id, ts: row.ts, level: row.level, proxy: row.proxy, payload: row.payload };
}

/**
 * Query stored entries, chronological order, newest page first semantics:
 * rows come back ascending so a tail view can append them directly; the
 * cursor (`nextBeforeId`) walks further into the past.
 */
export function queryLogs(query: LogQuery): LogPage {
  const db = getDb();
  const limit = Math.min(Math.max(query.limit ?? 500, 1), LOG_PAGE_LIMIT);
  const where = whereOf(query);
  const rows = db
    .select()
    .from(serverLogs)
    .where(where)
    .orderBy(desc(serverLogs.id))
    .limit(limit + 1)
    .all();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const [countRow] = db
    .select({ count: sql<number>`count(*)` })
    .from(serverLogs)
    .where(where)
    .all();
  return {
    items: page.map(toEntry).reverse(),
    total: countRow?.count ?? 0,
    hasMore,
    nextBeforeId: hasMore ? (page[page.length - 1]?.id ?? null) : null,
  };
}

/** Live tail support: entries newer than `afterId` (chronological). */
export function logsSince(serverId: string, afterId: number, limit = 500): StoredLog[] {
  return getDb()
    .select()
    .from(serverLogs)
    .where(and(eq(serverLogs.serverId, serverId), gt(serverLogs.id, afterId)))
    .orderBy(serverLogs.id)
    .limit(limit)
    .all()
    .map(toEntry);
}

/** Storage stats for the logs page footer. */
export function logStoreStatus(serverId: string): {
  rows: number;
  files: Array<{ file: string; day: string; bytes: number }>;
} {
  const [row] = getDb()
    .select({ count: sql<number>`count(*)` })
    .from(serverLogs)
    .where(eq(serverLogs.serverId, serverId))
    .all();
  let files: Array<{ file: string; day: string; bytes: number }> = [];
  try {
    const prefix = `${serverId}.`;
    for (const name of readdirSync(logDir())) {
      if (!name.startsWith(prefix) || !name.endsWith(".log")) continue;
      const m = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d{4}-\\d{2}-\\d{2})\\.log$`).exec(name);
      const full = path.join(logDir(), name);
      try {
        const st = statSync(full);
        if (st.isFile()) files.push({ file: name, day: m?.[1] ?? "", bytes: st.size });
      } catch {
        /* vanished between readdir and stat */
      }
    }
    files.sort((a, b) => (a.file < b.file ? 1 : -1));
  } catch {
    /* no dir yet */
  }
  return { rows: row?.count ?? 0, files };
}

/** Remove all stored state for one server (server deleted). */
export function purgeLogs(serverId: string): void {
  getDb().delete(serverLogs).where(eq(serverLogs.serverId, serverId)).run();
  try {
    for (const name of readdirSync(logDir())) {
      if (name.startsWith(`${serverId}.`) && name.endsWith(".log")) {
        try {
          unlinkSync(path.join(logDir(), name));
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* no dir yet */
  }
}

// ---- log level configuration ---------------------------------------------------

/** Settings key carrying the local instance's sing-box log level (HYPE-106). */
const LOCAL_LOG_LEVEL_KEY = "local_log_level";

/**
 * Desired sing-box log level for a server (DB, applied via apply pipeline).
 * SSH servers read their row column; the panel-local instance has no
 * servers row and reads the settings table instead.
 */
export function getLogLevel(serverId: string): string {
  if (serverId === LOCAL_SERVER_ID) {
    const [row] = getDb()
      .select()
      .from(settings)
      .where(eq(settings.key, LOCAL_LOG_LEVEL_KEY))
      .all();
    return row?.value ?? "info";
  }
  const [row] = getDb()
    .select({ logLevel: servers.logLevel })
    .from(servers)
    .where(eq(servers.id, serverId))
    .all();
  return row?.logLevel ?? "info";
}

/**
 * Persist the desired sing-box log level. Applying it to the running core
 * is the caller's job (apply pipeline), so a failed apply can roll back.
 */
export function setLogLevel(serverId: string, level: string): void {
  if (serverId === LOCAL_SERVER_ID) {
    const now = new Date().toISOString();
    getDb()
      .insert(settings)
      .values({ key: LOCAL_LOG_LEVEL_KEY, value: level, updatedAt: now })
      .onConflictDoUpdate({ target: settings.key, set: { value: level, updatedAt: now } })
      .run();
    return;
  }
  getDb()
    .update(servers)
    .set({ logLevel: level, updatedAt: new Date().toISOString() })
    .where(eq(servers.id, serverId))
    .run();
}
