import { getDb } from "../src/db";
import { panelUsers, sessions, settings, servers, auditLogs, inbounds, users, userInbound, configState, configRevisions, serverLogs, subTokens, subAccessLogs, subProfiles, devices, trafficSamples, serverMetrics } from "../src/db/schema";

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
  db.delete(subProfiles).run();
  // HYPE-106: devices has no FK to servers; clear it (and the other
  // no-longer-cascading child tables) explicitly per reset.
  db.delete(devices).run();
  db.delete(trafficSamples).run();
  db.delete(serverMetrics).run();
  // recreate the built-in default profile — ensureDefaultSubProfile only
  // runs once per process at first getDb(), but tests wipe everything
  getDb().insert(subProfiles).values({
    id: "profile-default",
    name: "默认（国内直连）",
    isDefault: true,
    builtin: true,
    routeRules: [
      { match: "geosite", value: "cn", outbound: "direct" },
    ],
    finalOutbound: "PROXY",
    options: { geositeCnDirect: true, blockAds: false, clashApi: true },
  }).run();
  db.delete(servers).run();
  db.delete(panelUsers).run();
  db.delete(settings).run();
}
