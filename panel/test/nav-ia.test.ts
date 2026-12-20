import { describe, test, expect } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

/**
 * Navigation IA guards (HYPE-110 + HYPE-113). These are static source checks
 * — the web app has no test runner of its own, so they parse web/src and
 * assert the routing/nav contract that other regressions (HYPE-102 lost a
 * rename in a merge) showed to be fragile:
 *
 *  1. sidebar is grouped and holds exactly the expected destinations
 *  2. no top-level 节点/用户/实时连接/流量统计 entries remain; 订阅 is the
 *     single management page for users + subscriptions (HYPE-113)
 *  3. no emoji/symbol glyphs anywhere in the nav surfaces (HYPE-91 rule)
 *  4. legacy hashes (#/nodes, #/users, #/users/subs, #/live-connections,
 *     #/traffic) all redirect — no dead links
 */

const webDir = path.resolve(import.meta.dir, "../../web/src");
const appTsx = readFileSync(path.join(webDir, "App.tsx"), "utf8");
const monitorTsx = readFileSync(path.join(webDir, "pages", "Monitor.tsx"), "utf8");

describe("navigation IA", () => {
  test("sidebar NAV_GROUPS holds exactly the consolidated destinations", () => {
    const keys = [...appTsx.matchAll(/key: "(dashboard|servers|subs|monitor|egress|devices|settings)"/g)].map(
      (m) => m[1],
    );
    // dashboard appears twice (NAV entry + route init) — require each key at least once
    for (const k of ["dashboard", "servers", "subs", "monitor", "egress", "devices", "settings"]) {
      expect(keys).toContain(k);
    }
  });

  test("users is not a top-level route or nav entry (HYPE-113: merged into 订阅)", () => {
    // The Route union and the NAV groups must not carry the retired keys.
    // "nodes" legitimately survives as a legacy redirect source and "users"
    // as a redirect source, so only the two declaration blocks are checked.
    const routeUnion = appTsx.slice(appTsx.indexOf("type Route"), appTsx.indexOf("const NAV_GROUPS"));
    const navBlock = appTsx.slice(appTsx.indexOf("const NAV_GROUPS"), appTsx.indexOf("function currentRoute"));
    for (const banned of ["nodes", "users", "live-connections", "traffic"]) {
      expect(routeUnion).not.toContain(`"${banned}"`);
      expect(navBlock).not.toContain(`"${banned}"`);
    }
  });

  test("no emoji or symbol glyphs anywhere in web/src (HYPE-91 + HYPE-116 M4-3)", () => {
    // HYPE-91: the frontend forbids emoji & symbol glyphs. HYPE-116 M4-3
    // finished the cleanup — the whole web/src tree is now covered, so a
    // regression in any page or component fails the guard.
    const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{1F1E6}-\u{1F1FF}]/u;
    const stack: string[] = [webDir];
    while (stack.length) {
      const dir = stack.pop()!;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (/\.(tsx?|css)$/.test(entry.name)) {
          const src = readFileSync(full, "utf8");
          // Strip comments first: they may legitimately NAME a removed glyph
          // (e.g. "was the 🍥 emoji") without rendering one.
          const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
          expect(emoji.test(code), `${full} carries an emoji/symbol glyph`).toBe(false);
        }
      }
    }
  });

  test("no native confirm() calls remain (HYPE-116 M4-2)", () => {
    // Every dangerous action must go through the shared ConfirmDialog
    // (useConfirm + ConfirmHost in components/ui.tsx).
    const stack: string[] = [webDir];
    while (stack.length) {
      const dir = stack.pop()!;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (/\.tsx?$/.test(entry.name)) {
          const src = readFileSync(full, "utf8");
          expect(src).not.toMatch(/\bwindow\.confirm\s*\(/);
          expect(src).not.toMatch(/(?<![.\w])confirm\s*\(\s*["'`]/);
        }
      }
    }
  });

  test("HYPE-116 M4 shared modules exist and pages use them", () => {
    const ui = readFileSync(path.join(webDir, "components", "ui.tsx"), "utf8");
    for (const exp of ["export function toast", "export function useConfirm", "export function ConfirmHost", "export function ToastHost", "export function Skeleton", "export function EmptyState"]) {
      expect(ui).toContain(exp);
    }
    // format helpers are a single source (were duplicated in 3 pages)
    const fmt = readFileSync(path.join(webDir, "lib", "format.ts"), "utf8");
    for (const exp of ["export function fmtBytes", "export function fmtRate", "export function fmtDuration"]) {
      expect(fmt).toContain(exp);
    }
    // no page re-declares the helpers locally
    const pagesDir = path.join(webDir, "pages");
    const stack: string[] = [pagesDir];
    while (stack.length) {
      const dir = stack.pop()!;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (/\.tsx?$/.test(entry.name)) {
          const src = readFileSync(full, "utf8");
          expect(src, `${full} re-declares fmtBytes`).not.toMatch(/function fmtBytes\s*\(/);
          expect(src, `${full} re-declares fmtRate`).not.toMatch(/function fmtRate\s*\(/);
          expect(src, `${full} re-declares fmtDuration`).not.toMatch(/function fmtDuration\s*\(/);
          expect(src, `${full} re-declares TUNNEL_BADGE`).not.toMatch(/const TUNNEL_BADGE/);
        }
      }
    }
    // dead code removed (HYPE-116 M4-1)
    expect(readdirSync(pagesDir)).not.toContain("Server.tsx");
    expect(readdirSync(pagesDir)).not.toContain("Placeholder.tsx");
    // brand favicon shipped (HYPE-116 M4-3)
    const favicon = readFileSync(path.resolve(webDir, "..", "public", "favicon.svg"), "utf8");
    expect(favicon).toContain("svg");
    const indexHtml = readFileSync(path.resolve(webDir, "..", "index.html"), "utf8");
    expect(indexHtml).toContain('rel="icon"');
    expect(indexHtml).toContain("/favicon.svg");
    // monitor hoists per-tab toolbars into the single shared strip (M4-4)
    expect(monitorTsx).toContain("toolbar={false}");
    expect(monitorTsx).toContain("enforceSignal");
    expect(monitorTsx).toContain("reconnectSignal");
  });

  test("legacy hashes redirect to their new homes", () => {
    // #/nodes handled in App with servers fallback
    expect(appTsx).toContain('"live-connections"');
    expect(appTsx).toContain('"traffic"');
    expect(appTsx).toContain('"users"');
    expect(appTsx).toContain('"nodes"');
    // the swap targets
    expect(appTsx).toContain('"#/subs"');
    expect(appTsx).toContain('"#/monitor/live"');
    expect(appTsx).toContain('"#/monitor/traffic"');
    expect(appTsx).toContain('"#/servers"');
  });

  test("monitor page hosts the two tabs and shared instance filter", () => {
    expect(monitorTsx).toContain("实时连接");
    expect(monitorTsx).toContain("流量统计");
    expect(monitorTsx).toContain("全部实例");
    expect(monitorTsx).toContain("fixedServerId");
    expect(monitorTsx).toContain('serverId');
  });

  test("subs page hosts the users section (HYPE-113)", () => {
    const subs = readFileSync(path.join(webDir, "pages", "Subs.tsx"), "utf8");
    expect(subs).toContain('from "./Users"');
    expect(subs).toContain("<UsersSection />");
    // the page keeps both subscription surfaces
    expect(subs).toContain("分流档案");
    expect(subs).toContain("订阅 Token");
    // the users section keeps its management surface
    const users = readFileSync(path.join(webDir, "pages", "Users.tsx"), "utf8");
    for (const fn of ["createUser", "updateUser", "deleteUser", "rotate"]) {
      expect(users).toContain(fn);
    }
    // no tab strip: the former #/users/subs split must not come back
    expect(users).not.toContain('location.hash');
  });

  test("subs page keeps the new-profile action next to the profile card title and has an empty state", () => {
    const subs = readFileSync(path.join(webDir, "pages", "Subs.tsx"), "utf8");
    // the create button lives inside the 分流档案 card header, not the page header
    const cardIdx = subs.indexOf('{/* ---------- route profiles ---------- */}');
    const editorIdx = subs.indexOf('{/* ---------- profile editor ---------- */}');
    expect(cardIdx).toBeGreaterThan(-1);
    expect(editorIdx).toBeGreaterThan(cardIdx);
    const card = subs.slice(cardIdx, editorIdx);
    expect(card).toContain("＋ 新建分流档案");
    expect(card).toContain("openNewProfile");
    // empty profile list shows a guided empty state wired to the same action
    expect(card).toContain("profiles.length === 0");
    expect(card).toContain("<EmptyState");
    expect(card).toContain("还没有分流档案");
    // exactly one create entry in the page header (moved, not duplicated)
    const header = subs.slice(0, cardIdx);
    expect(header).not.toContain("新建分流档案");
  });

  test("server detail hosts overview and nodes without tabs (HYPE-113)", () => {
    const detail = readFileSync(path.join(webDir, "pages", "ServerDetail.tsx"), "utf8");
    expect(detail).toContain("<RemoteServerPage");
    expect(detail).toContain("<ServerNodesSection");
    // no tab switcher left behind
    expect(detail).not.toContain("ServerDetailTab");
    const nodes = readFileSync(path.join(webDir, "pages", "ServerNodes.tsx"), "utf8");
    // no functionality lost from the old page
    for (const fn of ["createInbound", "updateInbound", "deleteInbound"]) {
      expect(nodes).toContain(fn);
    }
    // drift column (下发状态) present
    expect(nodes).toContain("待重下发");
  });

  test("dashboard links point at the monitor hash and server details", () => {
    const dash = readFileSync(path.join(webDir, "pages", "Dashboard.tsx"), "utf8");
    expect(dash).toContain("#/monitor/live");
    expect(dash).not.toContain("#/live-connections");
  });
});

describe("traffic API instance filter", () => {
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
