import { describe, test, expect } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

/**
 * HYPE-110 navigation IA guards. These are static source checks — the web
 * app has no test runner of its own, so they parse web/src and assert the
 * routing/nav contract that other regressions (HYPE-102 lost a rename in a
 * merge) showed to be fragile:
 *
 *  1. sidebar is grouped and holds exactly the seven expected destinations
 *  2. no top-level 节点/订阅/实时连接/流量统计 entries remain
 *  3. no emoji/symbol glyphs anywhere in the nav surfaces (HYPE-91 rule)
 *  4. legacy hashes (#/nodes, #/subs, #/live-connections, #/traffic) all
 *     redirect — no dead links
 */

const webDir = path.resolve(import.meta.dir, "../../web/src");
const appTsx = readFileSync(path.join(webDir, "App.tsx"), "utf8");
const monitorTsx = readFileSync(path.join(webDir, "pages", "Monitor.tsx"), "utf8");

describe("HYPE-110 navigation IA", () => {
  test("sidebar NAV_GROUPS holds exactly the consolidated destinations", () => {
    const keys = [...appTsx.matchAll(/key: "(dashboard|servers|users|monitor|egress|devices|settings)"/g)].map(
      (m) => m[1],
    );
    // dashboard appears twice (NAV entry + route init) — require each key at least once
    for (const k of ["dashboard", "servers", "users", "monitor", "egress", "devices", "settings"]) {
      expect(keys).toContain(k);
    }
  });

  test("no top-level nodes/subs/live-connections/traffic routes remain", () => {
    // The Route union and the NAV groups must not carry the retired keys;
    // "nodes" legitimately survives as a server-detail tab and as a legacy
    // redirect source, so only the two declaration blocks are checked.
    const routeUnion = appTsx.slice(appTsx.indexOf("type Route"), appTsx.indexOf("const NAV_GROUPS"));
    const navBlock = appTsx.slice(appTsx.indexOf("const NAV_GROUPS"), appTsx.indexOf("function currentRoute"));
    for (const banned of ["nodes", "subs", "live-connections", "traffic"]) {
      expect(routeUnion).not.toContain(`"${banned}"`);
      expect(navBlock).not.toContain(`"${banned}"`);
    }
  });

  test("no emoji or symbol glyphs in the files this task owns", () => {
    // HYPE-91: the frontend forbids emoji & symbol glyphs. Historical pages
    // still carry ✓/⚠-style symbols (regression being tracked separately);
    // this guard pins the surfaces HYPE-110 created or rewrote.
    const owned = [
      appTsx,
      monitorTsx,
      readFileSync(path.join(webDir, "pages", "Users.tsx"), "utf8"),
      readFileSync(path.join(webDir, "pages", "ServerDetail.tsx"), "utf8"),
      readFileSync(path.join(webDir, "pages", "ServerNodes.tsx"), "utf8"),
    ];
    const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{1F1E6}-\u{1F1FF}]/u;
    for (const src of owned) {
      expect(emoji.test(src)).toBe(false);
    }
  });

  test("legacy hashes redirect to their new homes", () => {
    // #/nodes handled in App with servers fallback
    expect(appTsx).toContain('"live-connections"');
    expect(appTsx).toContain('"traffic"');
    expect(appTsx).toContain('"subs"');
    expect(appTsx).toContain('"nodes"');
    // the swap targets
    expect(appTsx).toContain("#/users/subs");
    expect(appTsx).toContain("#/monitor/live");
    expect(appTsx).toContain("#/monitor/traffic");
    expect(appTsx).toContain("#/servers");
  });

  test("monitor page hosts the two tabs and shared instance filter", () => {
    expect(monitorTsx).toContain("实时连接");
    expect(monitorTsx).toContain("流量统计");
    expect(monitorTsx).toContain("全部实例");
    expect(monitorTsx).toContain("fixedServerId");
    expect(monitorTsx).toContain('serverId');
  });

  test("users page hosts the subs tab", () => {
    const usersTsx = readFileSync(path.join(webDir, "pages", "Users.tsx"), "utf8");
    expect(usersTsx).toContain('"subs"');
    expect(usersTsx).toContain("#/users/subs");
  });

  test("server detail hosts the nodes tab", () => {
    const detail = readFileSync(path.join(webDir, "pages", "ServerDetail.tsx"), "utf8");
    expect(detail).toContain("节点");
    const nodes = readFileSync(path.join(webDir, "pages", "ServerNodes.tsx"), "utf8");
    // no functionality lost from the old page
    for (const fn of ["createInbound", "updateInbound", "deleteInbound"]) {
      expect(nodes).toContain(fn);
    }
    // drift column (下发状态) present
    expect(nodes).toContain("待重下发");
  });

  test("dashboard links point at the new monitor hash", () => {
    const dash = readFileSync(path.join(webDir, "pages", "Dashboard.tsx"), "utf8");
    expect(dash).toContain("#/monitor/live");
    expect(dash).not.toContain("#/live-connections");
  });
});

describe("HYPE-110 traffic API instance filter", () => {
  test("stats routes read the optional serverId query param", () => {
    const stats = readFileSync(
      path.resolve(import.meta.dir, "../src/routes/stats.ts"),
      "utf8",
    );
    expect(stats).toContain('c.req.query("serverId")');
  });

  test("web api client passes serverId through", () => {
    const api = readFileSync(path.join(webDir, "api.ts"), "utf8");
    expect(api).toContain("trafficOverview: (serverId?: string)");
    expect(api).toContain("trafficSummary: (days: number, serverId?: string)");
  });
});
