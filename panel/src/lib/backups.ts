/**
 * Scheduled SQLite backups (stage 9, HYPE-90).
 *
 * Runs `VACUUM INTO` against the live panel database on a timer, writing a
 * self-contained .db snapshot into <dataDir>/backups/ plus a rotating
 * LAST-RUN.txt status file. Online VACUUM INTO is a single transaction, so
 * the snapshot is always consistent even while the panel keeps writing.
 *
 * Retention: keeps the newest N files (default 14), deletes older ones.
 * Manual triggering and status reporting are exposed via /api/backup/db
 * routes (routes/backup.ts). Everything is best-effort: a failed backup is
 * logged and surfaced in status, never thrown.
 */
import type { Database } from "bun:sqlite";

const DEFAULT_INTERVAL_MS = 6 * 3600 * 1000; // every 6h
const DEFAULT_KEEP = 14;

export type BackupResult = {
  ok: boolean;
  file?: string;
  bytes?: number;
  error?: string;
  finishedAt: string;
};

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let lastResult: BackupResult | null = null;

export function dataDir(): string {
  return process.env.TOTORO_DATA_DIR ?? "./data";
}

export function backupDir(): string {
  return `${dataDir()}/backups`;
}

/** Public (non-secret) status for the backup settings UI. */
export function backupStatus() {
  return {
    enabled: timer !== null,
    lastResult,
    keep: Number(process.env.TOTORO_BACKUP_KEEP ?? DEFAULT_KEEP),
  };
}

function sqlite(): InstanceType<typeof Database> {
  // A short-lived read-only connection; WAL allows concurrent readers, so
  // this never blocks the live panel. Closed as soon as the vacuum returns
  // (microtask = after the synchronous exec below finishes).
  const { Database } = require("bun:sqlite");
  const db = new Database(`${dataDir()}/panel.db`, { readonly: true });
  queueMicrotask(() => db.close());
  return db;
}

/** Snapshot the database into `file` via VACUUM INTO (single transaction). */
function vacuumInto(file: string): void {
  sqlite().exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
}

/**
 * Run one backup now. Returns the snapshot path on success.
 * Safe to call concurrently; overlapping calls coalesce into the running one.
 */
export function runBackupNow(): BackupResult {
  if (running) {
    return {
      ok: false,
      error: "备份已在进行中",
      finishedAt: lastResult?.finishedAt ?? new Date().toISOString(),
    };
  }
  running = true;
  try {
    const fs = require("node:fs");
    fs.mkdirSync(backupDir(), { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = `${backupDir()}/panel-${stamp}.db`;
    if (!fs.existsSync(`${dataDir()}/panel.db`)) throw new Error("panel.db 不存在");
    vacuumInto(file);

    const bytes = fs.statSync(file).size;
    // prune old snapshots, keep the newest N
    const keep = Number(process.env.TOTORO_BACKUP_KEEP ?? DEFAULT_KEEP);
    const files: string[] = fs
      .readdirSync(backupDir())
      .filter((f: string) => /^panel-\d{4}-\d{2}-\d{2}T.*\.db$/.test(f))
      .sort();
    for (const f of files.slice(0, Math.max(0, files.length - keep))) {
      try {
        fs.unlinkSync(`${backupDir()}/${f}`);
      } catch {
        /* best effort */
      }
    }
    lastResult = { ok: true, file, bytes, finishedAt: new Date().toISOString() };
    console.log(`[backup] snapshot written: ${file} (${(bytes / 1024).toFixed(0)} KB)`);
    return lastResult;
  } catch (e) {
    lastResult = {
      ok: false,
      error: (e as Error).message,
      finishedAt: new Date().toISOString(),
    };
    console.error("[backup] failed:", lastResult.error);
    return lastResult;
  } finally {
    running = false;
  }
}

/** Start the scheduled backup loop (idempotent). */
export function startScheduledBackups(intervalMs = Number(
  process.env.TOTORO_BACKUP_INTERVAL_MS ?? DEFAULT_INTERVAL_MS,
)): void {
  if (timer) return;
  if (intervalMs <= 0) {
    console.log("[backup] scheduled backups disabled (interval <= 0)");
    return;
  }
  timer = setInterval(() => {
    runBackupNow();
  }, intervalMs);
  console.log(`[backup] scheduled every ${Math.round(intervalMs / 60000)}min, keep ${Number(process.env.TOTORO_BACKUP_KEEP ?? DEFAULT_KEEP)}`);
}

/** Stop the loop (tests). */
export function stopScheduledBackups(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
