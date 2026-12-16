import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import ErrorBoundary from "./ErrorBoundary";
import LoginPage from "./pages/Login";
import DashboardPage from "./pages/Dashboard";
import ServersPage from "./pages/Servers";
import ServerDetail from "./pages/ServerDetail";
import SubsPage from "./pages/Subs";
import LiveConnectionsPage from "./pages/LiveConnections";
import DevicesPage from "./pages/Devices";
import MonitorPage, { monitorTabFromHash } from "./pages/Monitor";
import EgressPage from "./pages/Egress";
import SettingsPage, { settingsTabFromHash, type SettingsTab } from "./pages/Settings";

type Route =
  | "dashboard"
  | "servers"
  | "server-detail"
  | "egress"
  | "monitor"
  | "devices"
  | "subs"
  | "settings";

/**
 * HYPE-110: the sidebar holds grouped destinations only. HYPE-113 merged the
 * remaining split surfaces: users + subscriptions are one 订阅 page, and the
 * server detail page hosts overview + nodes in a single view (no tabs).
 */
const NAV_GROUPS: { label: string | null; items: { key: Route; label: string }[] }[] = [
  { label: null, items: [{ key: "dashboard", label: "仪表盘" }] },
  { label: "管理对象", items: [{ key: "servers", label: "服务器" }, { key: "subs", label: "订阅" }] },
  {
    label: "运营监控",
    items: [{ key: "monitor", label: "运营监控" }],
  },
  { label: "面板", items: [{ key: "egress", label: "本机代理" }, { key: "devices", label: "设备" }, { key: "settings", label: "设置" }] },
];

function currentRoute(): Route {
  const h = location.hash.replace("#/", "");
  if (h.startsWith("servers/")) return "server-detail";
  if (h === "monitor" || monitorTabFromHash(h) !== null) return "monitor";
  // HYPE-113: users lives inside the subs page; legacy user hashes resolve
  // here too (redirectLegacyHash normalizes them, this covers first paint).
  if (h === "subs" || h === "users" || h === "users/subs") return "subs";
  // HYPE-113: #/settings/<tab> deep links onto the settings page; plain
  // #/settings (the sidebar link) falls through to the NAV_GROUPS match.
  if (h.startsWith("settings/")) return "settings";
  for (const g of NAV_GROUPS) {
    for (const n of g.items) {
      if (n.key === h) return h as Route;
    }
  }
  // HYPE-103: 配置快照/审计日志/备份恢复/日志 moved into the Settings page;
  // legacy top-level hashes (#/revisions, #/audit, #/backup, #/logs) stay
  // addressable and map onto the matching settings tab.
  if (settingsTabFromHash(h) !== null) return "settings";
  return "dashboard";
}

/** Current settings tab from the hash; legacy hashes map to their tab. */
function currentSettingsTab(): SettingsTab {
  return settingsTabFromHash(location.hash.replace("#/", "")) ?? "account";
}

/** Extract the :id suffix of a #/servers/<id> hash, if present. */
function currentServerId(): string {
  const h = location.hash.replace("#/", "");
  return h.startsWith("servers/") ? decodeURIComponent(h.slice("servers/".length)) : "";
}

/**
 * HYPE-110 legacy-hash redirects. Runs before the first route resolution so
 * old bookmarks and in-page links keep working:
 *   #/nodes             → the single SSH server's detail view, else #/servers
 *   #/users, #/users/subs → #/subs (HYPE-113: 用户并入订阅页)
 *   #/live-connections  → #/monitor/live
 *   #/traffic           → #/monitor/traffic
 */
function redirectLegacyHash(): boolean {
  const h = location.hash.replace("#/", "");
  const swap = (to: string) => {
    location.hash = to;
    return true;
  };
  if (h === "nodes") {
    // The node inventory now lives per server. With exactly one SSH server
    // we can jump straight to its node tab; otherwise send the reader to the
    // server list to pick one.
    try {
      const servers = JSON.parse(sessionStorage.getItem("totoro.servers") ?? "[]") as {
        id: string;
        type: string;
      }[];
      const ssh = servers.filter((s) => s.type === "ssh");
      if (ssh.length === 1) return swap(`#/servers/${encodeURIComponent(ssh[0].id)}`);
    } catch {
      /* fall through to #/servers */
    }
    return swap("#/servers");
  }
  if (h === "users" || h === "users/subs") return swap("#/subs");
  if (h === "live-connections") return swap("#/monitor/live");
  if (h === "traffic") return swap("#/monitor/traffic");
  return false;
}

export default function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [username, setUsername] = useState<string | null>(null);
  const [route, setRoute] = useState<Route>(currentRoute());
  const [serverId, setServerId] = useState<string>(currentServerId());
  const [settingsTab, setSettingsTab] = useState<SettingsTab>(currentSettingsTab());
  const [monitorTab, setMonitorTab] = useState<"live" | "traffic">(
    monitorTabFromHash(location.hash.replace("#/", "")) ?? "live",
  );
  const [servers, setServers] = useState<{ id: string; name: string; type: string }[]>([]);

  const refreshAuth = useCallback(async () => {
    try {
      const me = await api.me();
      setAuthed(true);
      setUsername(me.username ?? null);
    } catch {
      setAuthed(false);
    }
  }, []);

  // Called after a successful login/setup: refresh auth state and clear the
  // #/login marker left by the 401 handler in api.ts.
  const onLogin = useCallback(async () => {
    await refreshAuth();
    if (location.hash.startsWith("#/login")) location.hash = "#/dashboard";
  }, [refreshAuth]);

  useEffect(() => {
    refreshAuth();
  }, [refreshAuth]);

  useEffect(() => {
    const onHash = () => {
      if (redirectLegacyHash()) return;
      setRoute(currentRoute());
      setServerId(currentServerId());
      setSettingsTab(currentSettingsTab());
      setMonitorTab(monitorTabFromHash(location.hash.replace("#/", "")) ?? "live");
      // A 401 anywhere redirects to #/login (see api.ts). Re-evaluate the
      // session so the shell swaps to the login view; this also catches
      // sessions that expire while the user is browsing. Setting the same
      // hash again fires no hashchange, so this cannot loop.
      if (location.hash.startsWith("#/login")) void refreshAuth();
    };
    window.addEventListener("hashchange", onHash);
    // One-shot catch-up for a legacy hash present at first paint (the
    // load-time hashchange event does not fire by itself).
    if (redirectLegacyHash()) return;
    return () => window.removeEventListener("hashchange", onHash);
  }, [refreshAuth]);

  useEffect(() => {
    if (!authed) return;
    api
      .servers()
      .then((list) => {
        const slim = list.map((s) => ({ id: s.id, name: s.name, type: s.type }));
        setServers(slim);
        // Remember the instance list so #/nodes can resolve its redirect
        // target even on a cold bookmark open.
        try {
          sessionStorage.setItem("totoro.servers", JSON.stringify(slim));
        } catch {
          /* sessionStorage unavailable — redirect falls back to #/servers */
        }
      })
      .catch(() => setServers([]));
  }, [authed]);

  if (authed === null) {
    return (
      <div className="flex h-screen items-center justify-center text-zinc-500">加载中…</div>
    );
  }

  if (!authed) {
    return <LoginPage onLogin={onLogin} />;
  }

  const activeKey = (key: Route): boolean => {
    if (key === "monitor") return route === "monitor";
    return route === key;
  };

  return (
    <div className="flex min-h-screen">
      {/* sidebar */}
      <aside className="sticky top-0 flex h-screen w-56 shrink-0 flex-col border-r border-zinc-800 bg-zinc-950">
        <div className="flex items-center gap-2 border-b border-zinc-800 px-5 py-4 font-semibold">
          <span>Totoro Panel</span>
        </div>
        <nav className="flex-1 space-y-4 overflow-y-auto px-3 py-4">
          {NAV_GROUPS.map((g, gi) => (
            <div key={gi} className="space-y-1">
              {g.label && (
                <div className="px-3 pb-1 text-[11px] font-medium uppercase tracking-wider text-zinc-600">
                  {g.label}
                </div>
              )}
              {g.items.map((n) => (
                <a
                  key={n.key}
                  href={`#/${n.key}`}
                  className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm ${
                    activeKey(n.key)
                      ? "bg-indigo-600/20 text-indigo-300"
                      : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
                  }`}
                >
                  <span>{n.label}</span>
                </a>
              ))}
            </div>
          ))}
        </nav>
        <div className="border-t border-zinc-800 px-5 py-3 text-xs text-zinc-500">
          <div>当前用户：{username ?? "-"}</div>
          <a
            href="#/settings"
            className="mt-1 inline-block text-zinc-400 hover:text-zinc-200"
          >
            账号设置 →
          </a>
        </div>
      </aside>

      {/* main */}
      <main className="min-w-0 flex-1 px-6 py-6">
        <ErrorBoundary>
          {route === "dashboard" && <DashboardPage />}
          {route === "servers" && <ServersPage />}
          {route === "server-detail" && serverId && (
            <ServerDetail serverId={serverId} />
          )}
          {route === "egress" && <EgressPage />}
          {route === "monitor" && <MonitorPage servers={servers} tab={monitorTab} />}
          {route === "devices" && <DevicesPage servers={servers} />}
          {route === "subs" && <SubsPage />}
          {route === "settings" && (
            <SettingsPage
              onChanged={refreshAuth}
              tab={settingsTab}
              servers={servers}
            />
          )}
        </ErrorBoundary>
      </main>
    </div>
  );
}
