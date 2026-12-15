import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { DDL } from "./ddl";
import { DEFAULT_ROUTE_RULES } from "../sub/profile";
import { dropLegacyLocalServerRow } from "../lib/local-migration";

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
  sub_tokens: [
    { name: "profile_id", ddl: "ALTER TABLE sub_tokens ADD COLUMN profile_id TEXT" },
    { name: "token_enc", ddl: "ALTER TABLE sub_tokens ADD COLUMN token_enc TEXT" },
  ],
  user_inbound: [
    // HYPE-99 drift detection: when the credential changed after the last
    // apply, the server config may still carry the old one. Existing rows
    // default to their created_at value (no known pending change).
    { name: "updated_at", ddl: "ALTER TABLE user_inbound ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''" },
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

/**
 * Create the built-in default route profile on first boot after the
 * sub_profiles table exists. Rules mirror the pre-HYPE-95 hard-coded
 * template exactly, so existing subscriptions render identically.
 */
function ensureDefaultSubProfile(sqlite: InstanceType<typeof Database>) {
  const existing = sqlite
    .query<{ n: number }, []>("SELECT count(*) AS n FROM sub_profiles")
    .get();
  if (Number(existing?.n ?? 0) > 0) return;
  sqlite.run(
    `INSERT INTO sub_profiles (id, name, is_default, route_rules, final_outbound, options, builtin, created_at, updated_at)
     VALUES (?, ?, 1, ?, 'PROXY', ?, 1, ?, ?)`,
    [
      "profile-default",
      "默认（国内直连）",
      JSON.stringify(DEFAULT_ROUTE_RULES),
      JSON.stringify({ geositeCnDirect: true, blockAds: false, clashApi: true }),
      new Date().toISOString(),
      new Date().toISOString(),
    ],
  );
  console.log("[db] built-in default sub profile created");
}

let db: PanelDatabase | null = null;
let sqliteRef: InstanceType<typeof Database> | null = null;

export function getDb(): PanelDatabase {
  if (db) return db;
  const dataDir = process.env.TOTORO_DATA_DIR ?? "./data";
  const fs = require("node:fs");
  fs.mkdirSync(dataDir, { recursive: true });
  const sqlite = new Database(`${dataDir}/panel.db`);
  sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  sqlite.exec(DDL);
  applyColumnMigrations(sqlite);
  // HYPE-106: the local sing-box instance is no longer a servers row.
  // Runs before drizzle init, straight on the raw handle; fresh databases
  // simply find nothing to migrate.
  dropLegacyLocalServerRow(sqlite);
  db = drizzle(sqlite, { casing: "snake_case" });
  ensureDefaultSubProfile(sqlite);
  sqliteRef = sqlite;
  return db;
}

/** Raw sqlite handle (rare low-level migrations). */
export function rawSqlite(): InstanceType<typeof Database> {
  if (!sqliteRef) getDb();
  return sqliteRef!;
}
