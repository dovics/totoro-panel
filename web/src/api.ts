export type Server = {
  id: string;
  name: string;
  type: string;
  publicHost: string;
  host?: string | null;
  port?: number | null;
  username?: string | null;
  authMode?: "ssh-config" | "password" | "private-key";
  hasSecret?: boolean;
  secretFingerprint?: string | null;
  notes?: string | null;
};

/** Secret material as sent in create/update bodies (plaintext, never read back). */
export type ServerSecretInput = {
  password?: string;
  privateKey?: string;
  passphrase?: string;
};

export type Inbound = {
  id: string;
  serverId: string;
  tag: string;
  type: "vless" | "hysteria2";
  listen: string;
  listenPort: number;
  enabled: boolean;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type Membership = {
  inboundId: string;
  tag: string;
  type: string;
  shareLink: string | null;
  /** Outbound address of the owning server (null when server row missing). */
  publicHost?: string | null;
};

export type ProxyUser = {
  id: string;
  username: string;
  note: string | null;
  enabled: boolean;
  quotaBytes: number;
  quotaReset: string;
  expiresAt: string | null;
  expired: boolean;
  memberships: Membership[];
  createdAt: string;
};

export type ConfigState = {
  serverId: string;
  appliedAt: string | null;
  status: "ok" | "failed" | null;
  lastError: string | null;
  runtime: { running: boolean; pid?: number; startedAt?: string; lastError?: string };
};

/** Credential drift report (HYPE-99): a server is drifted when a
 *  user_inbound credential changed after its last successful apply. */
export type ServerDrift = {
  serverId: string;
  serverName: string;
  serverType: string;
  drifted: boolean;
  lastCredentialChange?: string;
  lastAppliedAt?: string | null;
  affectedTags: string[];
};

export type ConfigDriftResponse = {
  servers: ServerDrift[];
  drifted: ServerDrift[];
};

export type RemoteOutput = {
  name: string;
  command: string;
  stdout: string;
  stderr: string;
  code: number;
};

export type RemoteStatus = {
  reachable: boolean;
  error?: string;
  system?: { kernel: string; memory: string; cpu: string };
  singbox?: {
    installed: boolean;
    version: string | null;
    serviceActive: boolean;
    serviceEnabled: boolean;
    configExists: boolean;
    configMtime: string | null;
  };
};

// ---- remote config import (HYPE-97) -------------------------------------------

export type ImportPlanUser = {
  remoteName: string | null;
  username: string;
  uuid?: string;
  password?: string;
  warnings: string[];
  possiblePanelUser: boolean;
  level: "ok" | "warn" | "unsupported";
};

export type ImportPlanInbound = {
  index: number;
  type: "vless" | "hysteria2";
  tag: string;
  originalTag: string;
  listen: string;
  listenPort: number;
  enabled: boolean;
  config: Record<string, unknown>;
  users: ImportPlanUser[];
  warnings: string[];
  level: "ok" | "warn" | "unsupported";
};

export type ImportPlan = {
  managed: { managed: boolean; reason: string };
  inbounds: ImportPlanInbound[];
  orphanUsers: ImportPlanUser[];
  unmapped: { kind: string; name: string; reason: string }[];
  notes: string[];
};

export type ImportPreviewReply = {
  ok: boolean;
  previewId: string;
  plan: ImportPlan;
  expiresAt: number;
  existingTags?: string[];
};

export type ImportApplyReply = {
  ok: boolean;
  serverId: string;
  importedInboundIds: string[];
  importedUsernames: string[];
  skippedUsers: string[];
  steps: { step: string; ok: boolean; detail: string }[];
  error?: string;
};

// ---- bootstrap wizard progress ------------------------------------------------

export type ProgressStepView = { step: string; ok: boolean; detail: string; at: string };

export type BootstrapProgress = {
  serverId: string;
  status: "running" | "done" | "error";
  startedAt: string;
  finishedAt: string | null;
  message: string | null;
  steps: ProgressStepView[];
};

export type BootstrapProgressReply = {
  ok: boolean;
  running: boolean;
  progress: BootstrapProgress | null;
};

// ---- live monitoring (M3-1) --------------------------------------------------

export type TunnelState = {
  serverId: string;
  localPort: number | null;
  status: "connected" | "connecting" | "reconnecting" | "error";
  lastConnectedAt: string | null;
  lastError: string | null;
};

export type LogEntry = {
  ts: string;
  level: string;
  proxy: string;
  payload: string;
};

export type StoredLog = LogEntry & { id: number };

export type LogPage = {
  items: StoredLog[];
  total: number;
  hasMore: boolean;
  nextBeforeId: number | null;
};

export type CollectorState = {
  serverId: string;
  running: boolean;
  status: "idle" | "connecting" | "connected" | "error";
  level: string;
  linesReceived: number;
  lastError: string | null;
  startedAt: string | null;
  lastLineAt: string | null;
};

export type LogStatusReply = {
  serverId: string;
  collector: CollectorState | null;
  store: { rows: number; files: Array<{ file: string; day: string; bytes: number }> };
  wsClients: number;
};

export type LogFilesReply = {
  serverId: string;
  activeFile: string;
  rows: number;
  files: Array<{ file: string; day: string; bytes: number }>;
};

export type LiveDevice = {
  ip: string;
  online: boolean;
  lastSeen: string | null;
  activeConns: number;
  upBps: number;
  downBps: number;
};

export type LiveConnection = {
  id: string;
  source: string;
  /** Client process name when known (local Clash API reports it). */
  process: string | null;
  dest: string;
  network: string;
  inboundTag: string;
  chains: string[];
  upBps: number;
  downBps: number;
  upTotal: number;
  downTotal: number;
  start: string;
  /** HYPE-105: destination hostname (SNI/host) when known. */
  destHost: string | null;
};

export type LiveSnapshot = {
  serverId: string;
  fetchedAt: string;
  upBps: number;
  downBps: number;
  /** Cumulative instance counters from the Clash API (since instance start). */
  downloadTotal: number;
  uploadTotal: number;
  devices: LiveDevice[];
  connections: LiveConnection[];
};

export type LiveConnectionsReply = {
  serverId: string;
  tunnel: TunnelState | null;
  poll: { lastPollAt: string | null; lastOkAt: string | null; lastPollError: string | null };
  snapshot: LiveSnapshot | null;
};

export type DeviceRow = {
  id: string;
  serverId: string;
  ip: string;
  alias: string | null;
  notes: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  online: boolean;
  activeConns: number;
  upBps: number;
  downBps: number;
};

export type DashboardLiveRow = {
  serverId: string;
  name: string;
  type: string;
  tunnelStatus: string | null;
  monitoring: boolean;
  upBps: number;
  downBps: number;
  activeConns: number;
  onlineDevices: number;
};

/**
 * Local proxy status for the dashboard card (HYPE-104): supervisor state
 * (from /api/local-egress/status) joined with the local instance's live
 * connection snapshot (fetched from its loopback Clash API).
 */
export type LocalLiveStatus = {
  status: LocalEgressStatus;
  live: {
    fetchedAt: string;
    upBps: number;
    downBps: number;
    activeConns: number;
    onlineDevices: number;
  } | null;
};

export type ConfigRevisionMeta = {
  rev: number;
  kind: "apply" | "rollback" | "import";
  summary: string | null;
  rollbackToRev: number | null;
  panelUsername: string | null;
  createdAt: string;
};

export type ConfigRevisionDetail = ConfigRevisionMeta & {
  json: unknown;
};

export type ConfigDiffLine = {
  kind: "changed" | "added" | "removed";
  path: string;
  before?: string;
  after?: string;
};

export type ConfigDiffResult = {
  before: number;
  after: number;
  lines: ConfigDiffLine[];
  unified: string;
};

export type AuditPage = {
  items: AuditEntry[];
  total: number;
  page: number;
  limit: number;
};

// ---- subscription route profiles (HYPE-95) ----------------------------------

export type SubRouteRule = {
  match: "domain_suffix" | "domain" | "domain_keyword" | "ip_cidr" | "geosite" | "geoip";
  value: string;
  outbound: "direct" | "PROXY" | "block";
};

export type SubProfileOptions = {
  geositeCnDirect?: boolean;
  blockAds?: boolean;
  clashApi?: boolean;
};

export type SubProfile = {
  id: string;
  name: string;
  isDefault: boolean;
  builtin: boolean;
  routeRules: SubRouteRule[];
  finalOutbound: "direct" | "PROXY" | "block";
  options: SubProfileOptions;
  tokenCount: number;
  createdAt: string;
  updatedAt: string;
};

export const SUB_FORMATS = ["clash", "singbox", "v2ray"] as const;
export type SubFormat = (typeof SUB_FORMATS)[number];

export type SubTokenRow = {
  id: string;
  userId: string;
  tokenTail: string;
  lastUserAgent: string | null;
  lastAccessAt: string | null;
  accessCount: number;
  profileId: string | null;
  createdAt: string;
  username: string | null;
  userEnabled: boolean;
  userExpired: boolean;
  /** Full subscription URL, decrypted on demand; null for legacy hash-only tokens. */
  subUrl: string | null;
  /** True when the bound user has inbounds on loopback-exit servers. */
  hasLoopbackNodes?: boolean;
};

export type SubAccessLog = {
  id: number;
  tokenId: string | null;
  outcome: string;
  format: string;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  tokenTail: string | null;
  username: string | null;
};

// ---- traffic statistics & quota (stage 6, HYPE-87) ---------------------------

export type QuotaUsageInfo = {
  usedBytes: number;
  upBytes: number;
  downBytes: number;
  quotaBytes: number;
  periodStart: string;
  periodEnd: string;
  exceeded: boolean;
};

export type TrafficOverviewRow = {
  id: string;
  username: string;
  enabled: boolean;
  expired: boolean;
  quotaBytes: number;
  quotaReset: string;
  usedBytes: number;
  upBytes: number;
  downBytes: number;
  recentBytes: number;
  exceeded: boolean;
  periodStart: string;
  periodEnd: string;
};

export type DailyPoint = { day: string; upBytes: number; downBytes: number };
export type HourlyPoint = { hourStart: string; upBytes: number; downBytes: number };

export type UserTrafficBundle = {
  user: {
    id: string;
    username: string;
    enabled: boolean;
    quotaBytes: number;
    quotaReset: string;
    expiresAt: string | null;
  };
  usage: QuotaUsageInfo;
  usageLabel: string;
  quotaLabel: string | null;
  daily: DailyPoint[];
  devices: { id: string; serverId: string; ip: string; alias: string | null; lastSeenAt: string }[];
};

export type QuotaEventRow = {
  id: string;
  userId: string;
  event: string;
  reason: string | null;
  createdAt: string;
};

export type ServerMetricPoint = {
  sampledAt: string;
  cpuPercent: number;
  load1: number;
  memTotal: number;
  memUsed: number;
  diskTotal: number;
  diskUsed: number;
  netRxBps: number;
  netTxBps: number;
};

export type ServerMetricsReply = {
  serverId: string;
  hours: number;
  series: ServerMetricPoint[];
  lastSample: { at: string | null; metrics: Record<string, number> | null };
};

export type SamplerStatus = {
  lastRunAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
};

export type AuditEntry = {
  id: string;
  createdAt: string;
  panelUserId: string | null;
  panelUsername: string | null;
  action: string;
  target: string | null;
  detail: string | null;
  ip: string | null;
};

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data?.error) msg = data.error;
    } catch {
      /* ignore */
    }
    if (res.status === 401) {
      // On a 401 the session is gone (expired / logged in elsewhere). Send the
      // user to the login view instead of reloading the page: the app shell
      // renders the login form whenever auth check fails, and using the hash
      // (not location.reload) avoids a full-page reload loop while setup is
      // still pending. The login route lives in the App shell, so the hash is
      // just a marker the shell can inspect.
      if (!location.hash.startsWith("#/login")) location.hash = "#/login";
    }
    throw new ApiError(res.status, msg);
  }
  return res.json() as Promise<T>;
}

export const api = {
  // auth
  login: (username: string, password: string) =>
    req<{ ok: boolean; username: string }>("POST", "/api/auth/login", { username, password }),
  logout: () => req<{ ok: boolean }>("POST", "/api/auth/logout"),
  me: () => req<{ authenticated: boolean; username: string | null; needsSetup: boolean }>("GET", "/api/auth/me"),
  status: () => req<{ needsSetup: boolean; authenticated: boolean }>("GET", "/api/auth/status"),
  setup: (username: string, password: string) =>
    req<{ ok: boolean }>("POST", "/api/auth/setup", { username, password }),
  changePassword: (currentPassword: string, newPassword: string) =>
    req<{ ok: boolean }>("POST", "/api/auth/password", { currentPassword, newPassword }),

  // servers
  servers: () => req<Server[]>("GET", "/api/servers-config"),
  createServer: (body: unknown) => req<Server>("POST", "/api/servers-config", body),
  updateServer: (id: string, body: unknown) => req<Server>("PATCH", `/api/servers-config/${id}`, body),
  deleteServer: (id: string) => req<{ ok: boolean }>("DELETE", `/api/servers-config/${id}`),
  sshTest: (id: string) =>
    req<{ ok: boolean; message?: string }>("POST", `/api/servers-config/${id}/ssh-test`),
  bootstrapState: (id: string) =>
    req<{
      serverId: string;
      hasInbounds: boolean;
      hasUsers: boolean;
      bootstrapped: boolean;
      protocols: { vless: boolean; hysteria2: boolean };
    }>("GET", `/api/servers-config/${id}/bootstrap-state`),
  bootstrapProgress: (id: string) =>
    req<BootstrapProgressReply>("GET", `/api/servers-config/${id}/bootstrap-progress`),
  bootstrap: (
    id: string,
    body: {
      protocols?: ("vless" | "hysteria2")[];
      vlessPort?: number;
      hy2Port?: number;
      adminUsername?: string;
      deployAfter?: boolean;
    },
  ) =>
    req<{
      ok: boolean;
      alreadyBootstrapped: boolean;
      serverId: string;
      steps: { step: string; ok: boolean; detail: string }[];
      inboundIds: string[];
      userId: string | null;
      username: string | null;
      revision?: number;
      error?: string;
    }>("POST", `/api/servers-config/${id}/bootstrap`, body),
  configState: (id: string) => req<ConfigState>("GET", `/api/servers/${id}/config-state`),
  configDrift: () =>
    req<ConfigDriftResponse>("GET", "/api/config-drift"),
  apply: (id: string) =>
    req<{ ok: boolean; warnings: string[] }>("POST", `/api/servers/${id}/apply`),
  // HYPE-109: one-click drift sync — re-push the current expected config and
  // restart the server's sing-box, clearing the drift flag on success.
  syncConfig: (id: string) =>
    req<{
      ok: boolean;
      warnings: string[];
      revision?: number;
      mode?: "local" | "ssh";
      stage?: string;
      error?: string;
    }>("POST", `/api/servers/${id}/sync-config`),
  configPreview: (id: string) =>
    req<{ ok: boolean; json: unknown; warnings: string[] }>(
      "GET",
      `/api/servers/${id}/config-preview`,
    ),
  startServer: (id: string) => req<{ ok: boolean }>("POST", `/api/servers/${id}/start`),
  stopServer: (id: string) => req<{ ok: boolean }>("POST", `/api/servers/${id}/stop`),

  // remote servers (SSH, M2b-1)
  remoteStatus: (id: string) =>
    req<RemoteStatus>("GET", `/api/servers/${id}/remote-status`),
  remoteInstall: (id: string) =>
    req<{ ok: boolean; version: string; outputs: RemoteOutput[] }>(
      "POST",
      `/api/servers/${id}/remote-install`,
    ),
  remoteApply: (id: string) =>
    req<{ ok: boolean; warnings: string[]; revision?: number }>(
      "POST",
      `/api/servers/${id}/remote-apply`,
    ),
  remoteStart: (id: string) =>
    req<{ ok: boolean }>("POST", `/api/servers/${id}/remote-start`),
  remoteStop: (id: string) =>
    req<{ ok: boolean }>("POST", `/api/servers/${id}/remote-stop`),
  remoteConfig: (id: string) =>
    req<{ ok: boolean; json: unknown }>("GET", `/api/servers/${id}/remote-config`),
  remoteBackups: (id: string) =>
    req<{ file: string; mtime: string }[]>("GET", `/api/servers/${id}/remote-backups`),

  // remote config import (HYPE-97)
  importPreview: (id: string) =>
    req<ImportPreviewReply>("POST", `/api/servers/${id}/import/preview`),
  importPreviewGet: (id: string, previewId: string) =>
    req<ImportPreviewReply>("GET", `/api/servers/${id}/import/preview/${encodeURIComponent(previewId)}`),
  importConfirm: (
    id: string,
    body: {
      previewId: string;
      importInboundIndexes: number[];
      skipUsernames?: string[];
      tagRenames?: Record<string, string>;
      usernameRenames?: Record<string, string>;
    },
  ) => req<ImportApplyReply>("POST", `/api/servers/${id}/import/confirm`, body),
  importDeploy: (id: string) =>
    req<{ ok: boolean; stage?: string; error?: string; warnings?: string[]; revision?: number | null }>(
      "POST",
      `/api/servers/${id}/import/deploy`,
    ),

  // audit — GET /api/audit returns a paginated page ({items,total,page,limit});
  // unwrap to the entry array for the simple "latest N" consumers
  // (Dashboard / Settings). Use auditQuery() for the full audit page UI.
  audit: async (limit = 100): Promise<AuditEntry[]> => {
    const page = await req<AuditPage>("GET", `/api/audit?limit=${limit}`);
    return page.items ?? [];
  },
  auditQuery: (params: {
    page?: number;
    limit?: number;
    action?: string;
    from?: string;
    to?: string;
    q?: string;
  }) => {
    const usp = new URLSearchParams();
    if (params.page) usp.set("page", String(params.page));
    if (params.limit) usp.set("limit", String(params.limit));
    if (params.action) usp.set("action", params.action);
    if (params.from) usp.set("from", params.from);
    if (params.to) usp.set("to", params.to);
    if (params.q) usp.set("q", params.q);
    return req<AuditPage>("GET", `/api/audit?${usp.toString()}`);
  },
  auditActions: () => req<string[]>("GET", "/api/audit/actions"),

  // config revisions / rollback
  revisions: (serverId: string) =>
    req<ConfigRevisionMeta[]>("GET", `/api/servers/${serverId}/revisions`),
  revision: (serverId: string, rev: number) =>
    req<ConfigRevisionDetail>("GET", `/api/servers/${serverId}/revisions/${rev}`),
  revisionDiff: (serverId: string, before: number, after: number) =>
    req<ConfigDiffResult>("POST", `/api/servers/${serverId}/revisions/diff`, { before, after }),
  revisionReveal: (serverId: string, rev: number) =>
    req<{ rev: number; json: unknown }>(
      "POST",
      `/api/servers/${serverId}/revisions/${rev}/reveal`,
    ),
  rollback: (serverId: string, rev: number) =>
    req<{ ok: boolean; restoredRev: number; warnings: string[] }>(
      "POST",
      `/api/servers/${serverId}/revisions/${rev}/rollback`,
    ),

  // backup export / import
  exportBackup: () =>
    req<Record<string, unknown>>("GET", "/api/safety/backup/export"),
  importBackup: (payload: unknown) =>
    req<{ ok: boolean; mode: string; revision: number | null; applied: boolean }>(
      "POST",
      "/api/safety/backup/import",
      payload,
    ),

  // sqlite snapshot backups (stage 9)
  dbBackupStatus: () =>
    req<DbBackupStatus>("GET", "/api/backup/db"),
  dbBackupRun: () =>
    req<DbBackupResult>("POST", "/api/backup/db/run"),
  dbBackupDelete: (file: string) =>
    req<{ ok: boolean }>("DELETE", `/api/backup/db/${encodeURIComponent(file)}`),

  // live monitoring (M3-1)
  tunnelEnsure: (id: string) =>
    req<{ ok: boolean; state: TunnelState | null }>("POST", `/api/servers/${id}/tunnel/ensure`),
  tunnelStop: (id: string) =>
    req<{ ok: boolean }>("POST", `/api/servers/${id}/tunnel/stop`),
  tunnels: () =>
    req<{ tunnels: TunnelState[] }>("GET", `/api/tunnels`),
  liveConnections: (id: string) =>
    req<LiveConnectionsReply>("GET", `/api/servers/${id}/live-connections`),
  devices: (serverId?: string) =>
    req<{ devices: DeviceRow[] }>(
      "GET",
      `/api/devices${serverId ? `?serverId=${encodeURIComponent(serverId)}` : ""}`,
    ),
  updateDevice: (id: string, body: { alias?: string | null; notes?: string | null }) =>
    req<{ ok: boolean; device: DeviceRow }>("PATCH", `/api/devices/${id}`, body),
  deleteDevice: (id: string) => req<{ ok: boolean }>("DELETE", `/api/devices/${id}`),
  killConnection: (serverId: string, connId: string) =>
    req<{ ok: boolean }>("DELETE", `/api/servers/${serverId}/clash/connections/${connId}`),
  dashboardLive: () =>
    req<{ servers: DashboardLiveRow[]; fetchedAt: string }>("GET", `/api/dashboard-live`),
  localLive: () => req<LocalLiveStatus>("GET", `/api/local-live`),

  // inbounds (consumed by M2a-2 pages); pass "" for all instances
  inbounds: (serverId: string) =>
    serverId
      ? req<Inbound[]>("GET", `/api/inbounds?serverId=${encodeURIComponent(serverId)}`)
      : req<Inbound[]>("GET", `/api/inbounds`),
  createInbound: (body: unknown) => req<Inbound>("POST", "/api/inbounds", body),
  updateInbound: (id: string, body: unknown) => req<Inbound>("PATCH", `/api/inbounds/${id}`, body),
  deleteInbound: (id: string) => req<{ ok: boolean }>("DELETE", `/api/inbounds/${id}`),

  // users (consumed by M2a-2 pages)
  users: (serverId: string) =>
    req<ProxyUser[]>("GET", `/api/users?serverId=${encodeURIComponent(serverId)}`),
  createUser: (body: unknown) => req<ProxyUser>("POST", "/api/users", body),
  updateUser: (id: string, body: unknown) => req<ProxyUser>("PATCH", `/api/users/${id}`, body),
  deleteUser: (id: string) => req<{ ok: boolean }>("DELETE", `/api/users/${id}`),
  userShare: (id: string) =>
    req<{ inboundId: string; tag: string; shareLink: string }[]>("GET", `/api/users/${id}/share`),
  setUserInbounds: (id: string, inboundIds: string[]) =>
    req<{ ok: boolean }>("PUT", `/api/users/${id}/inbounds`, { inboundIds }),
  rotate: (userId: string, inboundId: string) =>
    req<{
      ok: boolean;
      /** HYPE-99: result of the server config resync triggered by the rotation. */
      resync?: { ok: boolean; serverIds: string[]; errors: string[] };
    }>("POST", `/api/users/${userId}/rotate/${inboundId}`),

  // traffic stats & quota (stage 6); optional serverId filters by instance (HYPE-110)
  trafficOverview: (serverId?: string) =>
    req<{ users: TrafficOverviewRow[]; fetchedAt: string }>(
      "GET",
      serverId ? `/api/traffic/overview?serverId=${encodeURIComponent(serverId)}` : `/api/traffic/overview`,
    ),
  trafficSummary: (days: number, serverId?: string) =>
    req<{ days: number; series: DailyPoint[] }>(
      "GET",
      `/api/traffic/summary?days=${days}${serverId ? `&serverId=${encodeURIComponent(serverId)}` : ""}`,
    ),
  trafficDaily: (userId: string, days: number) =>
    req<{ userId: string; days: number; series: DailyPoint[] }>(
      "GET",
      `/api/traffic/daily?userId=${encodeURIComponent(userId)}&days=${days}`,
    ),
  trafficHourly: (userId: string, hours: number) =>
    req<{ userId: string; hours: number; series: HourlyPoint[] }>(
      "GET",
      `/api/traffic/hourly?userId=${encodeURIComponent(userId)}&hours=${hours}`,
    ),
  userTraffic: (id: string) =>
    req<UserTrafficBundle>("GET", `/api/users/${id}/traffic`),
  unblockUser: (id: string) =>
    req<{ ok: boolean }>("POST", `/api/users/${id}/unblock`),
  quotaHistory: (id: string) =>
    req<{ events: QuotaEventRow[] }>("GET", `/api/users/${id}/quota-history`),
  quotaEnforce: () =>
    req<{ ok: boolean; checked: number; disabled: string[]; errors: string[] }>(
      "POST",
      `/api/quota/enforce`,
    ),
  serverMetrics: (id: string, hours: number) =>
    req<ServerMetricsReply>("GET", `/api/servers/${id}/metrics?hours=${hours}`),
  statsStatus: (id: string) =>
    req<{ serverId: string; sampler: SamplerStatus }>("GET", `/api/servers/${id}/stats-status`),

  // subscription route profiles (HYPE-95)
  subProfiles: () =>
    req<{ profiles: SubProfile[]; templates: { key: string; label: string }[] }>(
      "GET",
      "/api/sub-profiles",
    ),
  createSubProfile: (body: Partial<SubProfile>) =>
    req<{ profile: SubProfile }>("POST", "/api/sub-profiles", body),
  updateSubProfile: (id: string, body: Partial<SubProfile>) =>
    req<{ profile: SubProfile }>("PATCH", `/api/sub-profiles/${id}`, body),
  deleteSubProfile: (id: string) =>
    req<{ ok: boolean }>("DELETE", `/api/sub-profiles/${id}`),
  resetSubProfile: (id: string) =>
    req<{ profile: SubProfile }>("POST", `/api/sub-profiles/${id}/reset`),

  // subscription tokens (HYPE-89 + HYPE-95 profile binding)
  subTokens: () =>
    req<{
      baseOrigin: string;
      tokens: SubTokenRow[];
    }>("GET", "/api/subs"),
  issueSubToken: (userId: string, profileId?: string | null) =>
    req<{ token: SubTokenRow; subUrl: string }>(
      "POST",
      "/api/subs",
      profileId ? { userId, profileId } : { userId },
    ),
  rotateSubToken: (id: string) =>
    req<{ token: SubTokenRow; subUrl: string }>("POST", `/api/subs/${id}/rotate`),
  revokeSubToken: (id: string) => req<{ ok: boolean }>("DELETE", `/api/subs/${id}`),
  setSubTokenProfile: (id: string, profileId: string | null) =>
    req<{ ok: boolean; profileId: string | null }>("PATCH", `/api/subs/${id}`, {
      profileId,
    }),
  subAccessLogs: (limit = 100) =>
    req<{ items: SubAccessLog[] }>("GET", `/api/subs/access-logs?limit=${limit}`),

  // logs (M3-3)
  logStatus: (serverId: string) =>
    req<LogStatusReply>("GET", `/api/logs/status?serverId=${encodeURIComponent(serverId)}`),
  logHistory: (
    serverId: string,
    opts?: { level?: string[]; q?: string; from?: string; to?: string; limit?: number },
  ) => {
    const p = new URLSearchParams({ serverId });
    if (opts?.level?.length) p.set("level", opts.level.join(","));
    if (opts?.q) p.set("q", opts.q);
    if (opts?.from) p.set("from", opts.from);
    if (opts?.to) p.set("to", opts.to);
    if (opts?.limit) p.set("limit", String(opts.limit));
    return req<LogPage>("GET", `/api/logs/history?${p.toString()}`);
  },
  logPage: (
    serverId: string,
    opts?: { beforeId?: number; level?: string[]; q?: string; from?: string; to?: string; limit?: number },
  ) => {
    const p = new URLSearchParams({ serverId });
    if (opts?.beforeId) p.set("beforeId", String(opts.beforeId));
    if (opts?.level?.length) p.set("level", opts.level.join(","));
    if (opts?.q) p.set("q", opts.q);
    if (opts?.from) p.set("from", opts.from);
    if (opts?.to) p.set("to", opts.to);
    if (opts?.limit) p.set("limit", String(opts.limit));
    return req<LogPage>("GET", `/api/logs?${p.toString()}`);
  },
  logFiles: (serverId: string) =>
    req<LogFilesReply>("GET", `/api/logs/files?serverId=${encodeURIComponent(serverId)}`),
  logPrune: () => req<{ ok: boolean; rows: number; files: number }>("POST", "/api/logs/prune"),
  logLevel: (id: string) =>
    req<{ serverId: string; level: string; collector: CollectorState | null }>(
      "GET",
      `/api/servers/${id}/log-level`,
    ),
  setLogLevel: (id: string, level: string) =>
    req<{ ok: boolean; level?: string; changed?: boolean; applied?: boolean; error?: string }>(
      "PUT",
      `/api/servers/${id}/log-level`,
      { level },
    ),
  logCollectorStart: (id: string) =>
    req<{ ok: boolean; collector: CollectorState }>(
      "POST",
      `/api/servers/${id}/log-collector/start`,
    ),
  logCollectorStop: (id: string) =>
    req<{ ok: boolean; collector: CollectorState | null }>(
      "POST",
      `/api/servers/${id}/log-collector/stop`,
    ),

  // local mixed egress (HYPE-96)
  egressGet: () => req<LocalEgressSettings>("GET", "/api/local-egress"),
  egressUpdate: (body: LocalEgressUpdateInput) =>
    req<LocalEgressApplyReply>("PUT", "/api/local-egress", body),
  egressStatus: () => req<LocalEgressStatus>("GET", "/api/local-egress/status"),
  egressStart: () => req<EgressLifecycleReply>("POST", "/api/local-egress/start"),
  egressStop: () => req<EgressLifecycleReply>("POST", "/api/local-egress/stop"),
};

// ---- sqlite snapshot backups (stage 9) ----
export type DbBackupFile = {
  file: string;
  bytes: number;
  mtime: string;
};
export type DbBackupStatus = {
  enabled: boolean;
  keep: number;
  lastResult: { ok: boolean; file?: string; bytes?: number; error?: string; finishedAt: string } | null;
  files: DbBackupFile[];
};
export type DbBackupResult = {
  ok: boolean;
  file?: string;
  bytes?: number;
  error?: string;
  finishedAt: string;
};

// ---- local mixed egress (HYPE-96) ----
export type LocalEgressSettings = {
  enabled: boolean;
  listenHost: string;
  port: number;
  auth: { username: string; hasPassword: boolean };
  chainServerId: string | null;
  chainInboundId: string | null;
  fallback: "direct";
  /** HYPE-112: start the local instance automatically on panel boot. */
  autoStart: boolean;
};
export type LocalEgressUpdateInput = {
  enabled?: boolean;
  listenHost?: string;
  port?: number;
  auth?: { username?: string; password?: string };
  chainServerId?: string; // "" clears
  chainInboundId?: string; // "" clears
  autoStart?: boolean; // HYPE-112
};
export type LocalEgressApplyReply = {
  ok: boolean;
  warnings?: string[];
  revision?: number;
  degraded?: string;
  error?: string;
  stage?: string;
  egress: LocalEgressSettings;
};
export type LocalEgressStatus = {
  enabled: boolean;
  port: number;
  listenHost: string;
  running: boolean;
  pid: number | null;
  startedAt: string | null;
  lastError: string | null;
  applyStatus: "ok" | "failed" | null;
  appliedAt: string | null;
  /** Non-null when egress is enabled but traffic exits directly (HYPE-99). */
  degraded: string | null;
  chain: { ok: boolean; tag?: string; reason?: string } | null;
  /** HYPE-112: how the running instance came up + boot-resume outcome. */
  startedBy: "auto" | "manual";
  resumeError: string | null;
};
export type EgressLifecycleReply = { ok: boolean; error?: string };
