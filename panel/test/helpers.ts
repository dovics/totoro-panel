import { getDb } from "../src/db";
import { panelUsers, sessions, settings, servers, auditLogs, inbounds, users, userInbound, configState, configRevisions, serverLogs, subTokens, subAccessLogs } from "../src/db/schema";

/**
 * Wipe all rows and re-run bootstrap. Test files share one SQLite database
 * and one process, so every suite that depends on bootstrap state must start
 * from a clean slate.
 */
export function resetDb() {
  const db = getDb();
  db.delete(sessions).run();
  db.delete(auditLogs).run();
  db.delete(userInbound).run();
  db.delete(users).run();
  db.delete(inbounds).run();
  db.delete(configRevisions).run();
  db.delete(configState).run();
  db.delete(serverLogs).run();
  db.delete(subAccessLogs).run();
  db.delete(subTokens).run();
  db.delete(servers).run();
  db.delete(panelUsers).run();
  db.delete(settings).run();
}
