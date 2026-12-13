import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { DDL } from "./ddl";

export type PanelDatabase = ReturnType<typeof drizzle>;

/**
 * Lightweight column migrations for tables that predate a schema addition.
 * CREATE TABLE IF NOT EXISTS only helps fresh databases; existing ones need
 * explicit ALTER TABLE ADD COLUMN for columns added later.
 */
const EXPECTED_COLUMNS: Record<string, Array<{ name: string; ddl: string }>> = {
  servers: [
    { name: "auth_mode", ddl: "ALTER TABLE servers ADD COLUMN auth_mode TEXT NOT NULL DEFAULT 'ssh-config'" },
    { name: "secret_enc", ddl: "ALTER TABLE servers ADD COLUMN secret_enc TEXT" },
    { name: "secret_fingerprint", ddl: "ALTER TABLE servers ADD COLUMN secret_fingerprint TEXT" },
    { name: "last_test_at", ddl: "ALTER TABLE servers ADD COLUMN last_test_at TEXT" },
    { name: "last_test_ok", ddl: "ALTER TABLE servers ADD COLUMN last_test_ok INTEGER" },
    { name: "last_test_message", ddl: "ALTER TABLE servers ADD COLUMN last_test_message TEXT" },
    { name: "log_level", ddl: "ALTER TABLE servers ADD COLUMN log_level TEXT NOT NULL DEFAULT 'info'" },
  ],
  sessions: [
    { name: "ip", ddl: "ALTER TABLE sessions ADD COLUMN ip TEXT" },
  ],
};

function applyColumnMigrations(sqlite: InstanceType<typeof Database>) {
  for (const [table, columns] of Object.entries(EXPECTED_COLUMNS)) {
    const existing = sqlite
      .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map((r) => r.name);
    if (!existing.length) continue; // table doesn't exist yet; DDL will create it
    for (const col of columns) {
      if (!existing.includes(col.name)) {
        sqlite.exec(col.ddl);
        console.log(`[db] added column ${table}.${col.name}`);
      }
    }
  }
}

let db: PanelDatabase | null = null;

export function getDb(): PanelDatabase {
  if (db) return db;
  const dataDir = process.env.TOTORO_DATA_DIR ?? "./data";
  const fs = require("node:fs");
  fs.mkdirSync(dataDir, { recursive: true });
  const sqlite = new Database(`${dataDir}/panel.db`);
  sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  sqlite.exec(DDL);
  applyColumnMigrations(sqlite);
  db = drizzle(sqlite, { casing: "snake_case" });
  return db;
}
