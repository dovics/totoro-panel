/**
 * One-time startup migration (HYPE-106): the panel-local sing-box used to be
 * seeded as a servers-table row (id='local', type='local'). It is now a pure
 * runtime instance keyed by LOCAL_SERVER_ID — servers rows are SSH remotes
 * only.
 *
 * Deleting the row is safe because no child table references servers(id)
 * anymore (HYPE-106 dropped those FKs): config_state, inbounds,
 * config_revisions, devices, traffic_samples, server_metrics and server_logs
 * all key on server_id directly, so the local instance's applied config,
 * nodes, snapshots, device ledger, traffic, metrics and logs survive the
 * row deletion untouched.
 *
 * The migration is idempotent: running on a fresh DB or an already migrated
 * one is a no-op. Before touching the row a one-shot `VACUUM INTO` backup is
 * written to <dataDir>/backups/pre-local-decouple-<ts>.db.
 */
import { LOCAL_SERVER_ID } from "./local-instance";

function backupBeforeMigration(sqlite: InstanceType<typeof import("bun:sqlite").Database>): void {
  try {
    const dataDir = process.env.TOTORO_DATA_DIR ?? "./data";
    const fs = require("node:fs") as typeof import("node:fs");
    const path = require("node:path") as typeof import("node:path");
    const dir = path.resolve(dataDir, "backups");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `pre-local-decouple-${Date.now()}.db`);
    sqlite.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    console.log(`[db] pre-migration backup written: ${file}`);
  } catch (e) {
    // a failed backup must not block the migration; the delete below is
    // recoverable by re-rendering and the row carries no secrets
    console.warn(`[db] pre-migration backup failed (continuing): ${(e as Error).message}`);
  }
}

export function dropLegacyLocalServerRow(
  sqlite: InstanceType<typeof import("bun:sqlite").Database>,
): void {
  const row = sqlite
    .query<{ id: string; type: string }, [string]>(`SELECT id, type FROM servers WHERE id = ?`)
    .get(LOCAL_SERVER_ID);
  if (!row) return; // fresh DB or already migrated

  // Only the panel-local row is special; a user-created 'ssh' row that
  // happens to be named "local" must never be touched.
  if (row.type !== "local") return;

  backupBeforeMigration(sqlite);
  sqlite.run(`DELETE FROM servers WHERE id = ? AND type = 'local'`, [LOCAL_SERVER_ID]);
  console.log("[db] legacy local servers row removed (local instance is no longer a servers row)");
}
