import { randomBytes } from "node:crypto";
import { sqliteTable, text, integer, real, index } from "drizzle-orm/sqlite-core";

/** Proxy servers the panel manages. Stage 2 only uses type='local'. */
export const servers = sqliteTable("servers", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** 'ssh' (remote). 'local' only survives in legacy/migration data. */
  type: text("type").notNull().default("ssh"),
  /** Address clients use to reach this server (share links). */
  publicHost: text("public_host").notNull().default("127.0.0.1"),
  host: text("host"),
  port: integer("port"),
  username: text("username"),
  /**
   * 'ssh-config' = resolve host via the local ~/.ssh/config (aliases and
   * keys are picked up by ssh2 from the user's own config); 'password' and
   * 'private-key' authenticate with the panel-stored encrypted secret
   * (secret_enc). See lib/server-secrets.ts.
   */
  authMode: text("auth_mode").notNull().default("ssh-config"),
  /** AES-256-GCM JSON secret ({password} | {privateKey, passphrase?}). */
  secretEnc: text("secret_enc"),
  /** Masked fingerprint for list/edit views — never the plaintext. */
  secretFingerprint: text("secret_fingerprint"),
  notes: text("notes"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  /** Populated by the last successful SSH test. */
  lastTestAt: text("last_test_at"),
  lastTestOk: integer("last_test_ok", { mode: "boolean" }),
  lastTestMessage: text("last_test_message"),
  /** Desired sing-box log level (applied through the apply pipeline). */
  logLevel: text("log_level").notNull().default("info"),
});

/** Inbound proxies ("nodes") rendered into sing-box inbounds. */
export const inbounds = sqliteTable("inbounds", {
  id: text("id").primaryKey(),
  /** HYPE-106: no FK — server_id 'local' holds the panel instance's nodes. */
  serverId: text("server_id").notNull(),
  tag: text("tag").notNull(),
  /** 'vless' (VLESS+Reality+Vision) | 'hysteria2' */
  type: text("type").notNull(),
  listen: text("listen").notNull().default("::"),
  listenPort: integer("listen_port").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  /** Protocol-specific options, validated by zod before insert. */
  config: text("config", { mode: "json" }).notNull(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

/** Panel users of the proxy. Credentials live in user_credentials. */
export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  username: text("username").notNull(),
  note: text("note"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  /** 0 = unlimited. */
  quotaBytes: integer("quota_bytes").notNull().default(0),
  /** 'none' | 'daily' | 'monthly' */
  quotaReset: text("quota_reset").notNull().default("none"),
  /** ISO datetime; null = never expires. */
  expiresAt: text("expires_at"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

/**
 * User <-> inbound membership plus the per-protocol credential
 * ({uuid} for vless, {password} for hysteria2). One row per user x inbound.
 */
export const userInbound = sqliteTable("user_inbound", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  inboundId: text("inbound_id")
    .notNull()
    .references(() => inbounds.id, { onDelete: "cascade" }),
  credential: text("credential").notNull(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  /** Last credential rotation; lets apply detect un-synced servers (HYPE-99). */
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

/** Last apply result per server (lightweight status line for the UI). */
export const configState = sqliteTable("config_state", {
  serverId: text("server_id").primaryKey(),
  configJson: text("config_json"),
  appliedAt: text("applied_at"),
  /** 'ok' | 'failed' */
  status: text("status"),
  lastError: text("last_error"),
});

/** Full config snapshots taken before every successful apply / rollback / import. */
export const configRevisions = sqliteTable(
  "config_revisions",
  {
    id: text("id").primaryKey(),
    /** HYPE-106: no FK — 'local' revisions belong to the panel instance. */
    serverId: text("server_id").notNull(),
    /** Monotonic per-server version number (starts at 1). */
    rev: integer("rev").notNull(),
    /** Rendered sing-box JSON at apply time, AES-GCM encrypted at rest. */
    configJson: text("config_json").notNull(),
    /** 'apply' | 'rollback' | 'import' */
    kind: text("kind").notNull(),
    /** For rollbacks: the config_revisions row this snapshot restored. */
    rollbackToRev: integer("rollback_to_rev"),
    summary: text("summary"),
    panelUserId: text("panel_user_id"),
    panelUsername: text("panel_username"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [index("idx_config_revisions_server_rev").on(t.serverId, t.rev)],
);

/** Audit trail for every privileged panel action. */
export const auditLogs = sqliteTable(
  "audit_logs",
  {
    id: text("id").primaryKey(),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    /** Null for pre-auth events (e.g. failed login attempts). */
    panelUserId: text("panel_user_id"),
    panelUsername: text("panel_username"),
    action: text("action").notNull(),
    /** Loose selector, e.g. "server:<id>" or "auth:login". */
    target: text("target"),
    detail: text("detail"),
    ip: text("ip"),
  },
  (t) => [index("audit_logs_created_idx").on(t.createdAt)],
);

/** Key-value panel state (first-boot setup watermark etc). */
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

/** Admin accounts for the panel itself. */
export const panelUsers = sqliteTable("panel_users", {
  id: text("id").primaryKey(),
  username: text("username").notNull(),
  passwordHash: text("password_hash").notNull(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

/** Server-side sessions (HttpOnly cookie holds the token). */
export const sessions = sqliteTable("sessions", {
  token: text("token").primaryKey(),
  panelUserId: text("panel_user_id")
    .notNull()
    .references(() => panelUsers.id, { onDelete: "cascade" }),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

/**
 * Device registry (stage 5, HYPE-86). One row per source IP ever seen
 * connecting through a server's inbounds. Auto-registered on first sight;
 * alias/notes are operator-editable. Live activity is NOT stored here —
 * it is derived in memory from Clash API connection snapshots.
 */
export const devices = sqliteTable(
  "devices",
  {
    id: text("id").primaryKey(),
    /** HYPE-106: no FK — 'local' entries belong to the panel instance. */
    serverId: text("server_id").notNull(),
    /** Client source IP as reported by sing-box (IPv4/IPv6, normalized). */
    ip: text("ip").notNull(),
    /** Operator-editable label (e.g. "My iPhone"). */
    alias: text("alias"),
    notes: text("notes"),
    firstSeenAt: text("first_seen_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [index("idx_devices_server_ip").on(t.serverId, t.ip)],
);

/**
 * Traffic samples (stage 6, HYPE-87). One row per (user, server, hour)
 * with per-sample deltas appended into the same row: the sampler polls
 * sing-box's v2ray-api QueryStats every ~30s, converts the read-and-reset
 * counters into byte deltas, and accumulates them here (atomic UPSERT,
 * never read-modify-write of a computed value).
 *
 * users with no traffic still get their sampler ticks recorded so "zero
 * traffic" hours are distinguishable from "no data".
 */
export const trafficSamples = sqliteTable(
  "traffic_samples",
  {
    id: text("id").primaryKey(),
    /** HYPE-106: no FK — 'local' traffic samples belong to the panel instance. */
    serverId: text("server_id").notNull(),
    /** Proxy user id (users table), or "__total__" for unattributed traffic. */
    userId: text("user_id").notNull(),
    /** Bucket start, ISO datetime truncated to the hour (UTC). */
    hourStart: text("hour_start").notNull(),
    /** "YYYY-MM-DD" (UTC) for cheap daily grouping. */
    day: text("day").notNull(),
    /** Delta bytes since the previous successful QueryStats read. */
    upBytes: integer("up_bytes").notNull().default(0),
    downBytes: integer("down_bytes").notNull().default(0),
    /** Aggregate per-hour counters (server-reported, monotonic read). */
    upTotal: integer("up_total").notNull().default(0),
    downTotal: integer("down_total").notNull().default(0),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [index("idx_traffic_user_day").on(t.userId, t.day), index("idx_traffic_server_day").on(t.serverId, t.day)],
);

/** Last traffic delta per (server, user) — in-memory only. */
/** Realtime log entries (stage 7, HYPE-88) — see lib/logstore.ts. */
export const serverLogs = sqliteTable(
  "server_logs",
  {
    /** Monotonic insertion id — also the cursor for pagination. */
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** HYPE-106: no FK — 'local' logs belong to the panel instance. */
    serverId: text("server_id").notNull(),
    ts: text("ts").notNull(),
    /** UTC day ("YYYY-MM-DD") for cheap retention pruning. */
    day: text("day").notNull(),
    /** debug | info | warn | error (as emitted by sing-box). */
    level: text("level").notNull(),
    /** Source stream, e.g. "clash" (Clash API /logs). */
    proxy: text("proxy").notNull().default("clash"),
    payload: text("payload").notNull(),
  },
  (t) => [index("idx_server_logs_server_ts").on(t.serverId, t.ts), index("idx_server_logs_server_level").on(t.serverId, t.level)],
);

/**
 * Per-user subscription tokens (stage 8, HYPE-89). One token per user;
 * the token secretly identifies the user on the public /sub/:token
 * endpoint (no panel login). Tokens are random 24-byte base64url values
 * stored twice: as a SHA-256 hash (lookup key) and AES-GCM encrypted
 * (token_enc) so the panel can always re-display the subscription URL
 * and QR code. Its plaintext sensitivity is bounded by the credentials
 * it unwraps, which are themselves stored decryptable.
 */
export const subTokens = sqliteTable(
  "sub_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** SHA-256 hex of the bearer token; lookup key for /sub/:token. */
    tokenHash: text("token_hash").notNull(),
    /** AES-256-GCM encrypted plaintext token; null for legacy hash-only rows. */
    tokenEnc: text("token_enc"),
    /** Last 4 chars of the plaintext token for UI identification. */
    tokenTail: text("token_tail").notNull(),
    /** Client app label of the last fetch (User-Agent), for the UI. */
    lastUserAgent: text("last_user_agent"),
    lastAccessAt: text("last_access_at"),
    accessCount: integer("access_count").notNull().default(0),
    /** Optional route profile override (sub_profiles.id); NULL = default. */
    profileId: text("profile_id"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [index("idx_sub_tokens_user").on(t.userId)],
);

/** Access trail for subscription URLs (per token fetch/miss). */
export const subAccessLogs = sqliteTable(
  "sub_access_logs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** sub_tokens.id, or null when the token was unknown. */
    tokenId: text("token_id"),
    /** "ok" (200) | "invalid" (404) | "disabled" (200, empty list). */
    outcome: text("outcome").notNull(),
    format: text("format").notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [index("idx_sub_access_created").on(t.createdAt)],
);

/**
 * Subscription route profiles (HYPE-95). A profile is an ordered list of
 * routing rules plus a final outbound that the subscription renderers turn
 * into sing-box route.rules / Clash rules. Exactly one row is the global
 * default (is_default=1); tokens without an explicit profile_id render
 * from the default profile, so existing subscriptions keep their behavior.
 */
export const subProfiles = sqliteTable("sub_profiles", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** Exactly one profile must be the default; enforced in routes. */
  isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
  /** JSON array of ordered SubRouteRule (validated by zod before insert). */
  routeRules: text("route_rules", { mode: "json" }).notNull(),
  /** Outbound for unmatched traffic: 'PROXY' | 'direct' | 'block'. */
  finalOutbound: text("final_outbound").notNull().default("PROXY"),
  /** JSON options: { geositeCnDirect, blockAds, clashApi }. */
  options: text("options", { mode: "json" }).notNull(),
  /** True for the built-in default profile that mirrors the old template. */
  builtin: integer("builtin", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type SubProfile = typeof subProfiles.$inferSelect;

export type Server = typeof servers.$inferSelect;

/** Quota state transitions (stage 6, HYPE-87) — audit trail for automation. */
export const quotaEvents = sqliteTable(
  "quota_events",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** 'disabled' | 'restored' */
    event: text("event").notNull(),
    /** Human-readable trigger, e.g. "超过月配额 10.0 GB"。 */
    reason: text("reason"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [index("idx_quota_events_user").on(t.userId, t.createdAt)],
);

/** Server resource samples (stage 6, HYPE-87) — CPU/mem/disk/net over SSH. */
export const serverMetrics = sqliteTable(
  "server_metrics",
  {
    id: text("id").primaryKey(),
    /** HYPE-106: no FK — 'local' metrics belong to the panel instance. */
    serverId: text("server_id").notNull(),
    sampledAt: text("sampled_at").notNull(),
    cpuCount: integer("cpu_count"),
    cpuPercent: real("cpu_percent"),
    load1: real("load1"),
    memTotal: integer("mem_total"),
    memUsed: integer("mem_used"),
    diskTotal: integer("disk_total"),
    diskUsed: integer("disk_used"),
    netRxBytes: integer("net_rx_bytes"),
    netTxBytes: integer("net_tx_bytes"),
    netRxBps: real("net_rx_bps"),
    netTxBps: real("net_tx_bps"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [index("idx_server_metrics_time").on(t.serverId, t.sampledAt)],
);
export type Inbound = typeof inbounds.$inferSelect;
export type Device = typeof devices.$inferSelect;
export type User = typeof users.$inferSelect;
export type UserInboundRow = typeof userInbound.$inferSelect;
export type ConfigState = typeof configState.$inferSelect;
export type ConfigRevision = typeof configRevisions.$inferSelect;
export type PanelUser = typeof panelUsers.$inferSelect;
export type AuditLog = typeof auditLogs.$inferSelect;
export type SubToken = typeof subTokens.$inferSelect;
