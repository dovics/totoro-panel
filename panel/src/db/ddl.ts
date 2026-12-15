/**
 * Idempotent DDL executed at startup. Hand-written to avoid a codegen
 * toolchain; must stay in sync with schema.ts.
 */
export const DDL = `
CREATE TABLE IF NOT EXISTS servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- HYPE-106: rows are SSH remotes only. 'local' survives as the type for
  -- the graveyard sentinel used by lib/local-migration.ts re-points.
  type TEXT NOT NULL DEFAULT 'ssh',
  public_host TEXT NOT NULL DEFAULT '127.0.0.1',
  host TEXT,
  port INTEGER,
  username TEXT,
  auth_mode TEXT NOT NULL DEFAULT 'ssh-config',
  secret_enc TEXT,
  secret_fingerprint TEXT,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_test_at TEXT,
  last_test_ok INTEGER,
  last_test_message TEXT,
  log_level TEXT NOT NULL DEFAULT 'info'
);

CREATE TABLE IF NOT EXISTS inbounds (
  id TEXT PRIMARY KEY,
  -- HYPE-106: no FK to servers — server_id 'local' holds the panel
  -- instance's inbounds without a servers row.
  server_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  type TEXT NOT NULL,
  listen TEXT NOT NULL DEFAULT '::',
  listen_port INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  config TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_inbounds_server_tag ON inbounds(server_id, tag);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  note TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  quota_bytes INTEGER NOT NULL DEFAULT 0,
  quota_reset TEXT NOT NULL DEFAULT 'none',
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username);

CREATE TABLE IF NOT EXISTS user_inbound (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  inbound_id TEXT NOT NULL REFERENCES inbounds(id) ON DELETE CASCADE,
  credential TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, inbound_id)
);

CREATE TABLE IF NOT EXISTS config_state (
  server_id TEXT PRIMARY KEY,
  config_json TEXT,
  applied_at TEXT,
  status TEXT,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS config_revisions (
  id TEXT PRIMARY KEY,
  -- HYPE-106: no FK to servers — revisions for the panel instance
  -- (server_id 'local') must survive without a servers row.
  server_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  config_json TEXT NOT NULL,
  kind TEXT NOT NULL,
  rollback_to_rev INTEGER,
  summary TEXT,
  panel_user_id TEXT,
  panel_username TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_config_revisions_server_rev ON config_revisions(server_id, rev);

CREATE TABLE IF NOT EXISTS panel_users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  panel_user_id TEXT NOT NULL REFERENCES panel_users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  panel_user_id TEXT,
  panel_username TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  -- HYPE-106: no FK to servers — the panel-local instance (server_id='local')
  -- keeps a device ledger without a servers row. SSH server deletion still
  -- cascades explicitly in route code where the row lifetime is managed.
  server_id TEXT NOT NULL,
  ip TEXT NOT NULL,
  alias TEXT,
  notes TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_server_ip ON devices(server_id, ip);
CREATE INDEX IF NOT EXISTS idx_devices_server_last_seen ON devices(server_id, last_seen_at);
CREATE TABLE IF NOT EXISTS traffic_samples (
  id TEXT PRIMARY KEY,
  -- HYPE-106: no FK to servers — the panel instance's traffic samples
  -- (server_id 'local') persist without a servers row.
  server_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  hour_start TEXT NOT NULL,
  day TEXT NOT NULL,
  up_bytes INTEGER NOT NULL DEFAULT 0,
  down_bytes INTEGER NOT NULL DEFAULT 0,
  up_total INTEGER NOT NULL DEFAULT 0,
  down_total INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_traffic_user_day ON traffic_samples(user_id, day);
CREATE INDEX IF NOT EXISTS idx_traffic_server_day ON traffic_samples(server_id, day);

CREATE TABLE IF NOT EXISTS quota_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quota_events_user ON quota_events(user_id, created_at);

CREATE TABLE IF NOT EXISTS server_metrics (
  id TEXT PRIMARY KEY,
  -- HYPE-106: no FK to servers — the panel instance's metrics (server_id
  -- 'local') persist without a servers row.
  server_id TEXT NOT NULL,
  sampled_at TEXT NOT NULL,
  cpu_count INTEGER,
  cpu_percent REAL,
  load1 REAL,
  mem_total INTEGER,
  mem_used INTEGER,
  disk_total INTEGER,
  disk_used INTEGER,
  net_rx_bytes INTEGER,
  net_tx_bytes INTEGER,
  net_rx_bps REAL,
  net_tx_bps REAL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_server_metrics_time ON server_metrics(server_id, sampled_at);

CREATE TABLE IF NOT EXISTS server_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- HYPE-106: no FK to servers — the panel instance's logs (server_id
  -- 'local') persist without a servers row.
  server_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  day TEXT NOT NULL,
  level TEXT NOT NULL,
  proxy TEXT NOT NULL DEFAULT 'clash',
  payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sub_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  token_enc TEXT,
  token_tail TEXT NOT NULL,
  last_user_agent TEXT,
  last_access_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  profile_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sub_tokens_user ON sub_tokens(user_id);

CREATE TABLE IF NOT EXISTS sub_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  route_rules TEXT NOT NULL,
  final_outbound TEXT NOT NULL DEFAULT 'PROXY',
  options TEXT NOT NULL,
  builtin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sub_access_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id TEXT,
  outcome TEXT NOT NULL,
  format TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sub_access_created ON sub_access_logs(created_at);
`;
