/**
 * Local sing-box instance identity (HYPE-106).
 *
 * The panel-managed sing-box running on the panel's own host is a runtime
 * instance, NOT a servers-table row. Its namespace keys (config dir,
 * config_state row, config_revisions, log files/devices, live poller)
 * keep using the fixed id below, but no servers record backs it:
 *   - servers-table rows are SSH remotes only (see sshServers());
 *   - every servers-table iteration must not treat "local" as one of them;
 *   - render/apply/stats/log paths branch on this id explicitly.
 *
 * Databases created before HYPE-106 may still carry a type='local' servers
 * row; the idempotent startup migration in db/index.ts removes it.
 */
export const LOCAL_SERVER_ID = "local";

/** True when the id refers to the panel-local sing-box instance. */
export function isLocalInstanceId(serverId: string): boolean {
  return serverId === LOCAL_SERVER_ID;
}

/** Remote SSH servers only — the local instance is not a servers row. */
export function sshServers() {
  // imported lazily-shaped to keep this module free of heavier deps
  const { getDb } = require("../db") as typeof import("../db");
  const { servers } = require("../db/schema") as typeof import("../db/schema");
  return getDb()
    .select()
    .from(servers)
    .all()
    .filter((s) => s.type === "ssh");
}
