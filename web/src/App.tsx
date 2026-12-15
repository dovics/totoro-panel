import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import ErrorBoundary from "./ErrorBoundary";
import LoginPage from "./pages/Login";
import DashboardPage from "./pages/Dashboard";
import ServersPage from "./pages/Servers";
import ServerDetail from "./pages/ServerDetail";
import NodesPage from "./pages/Nodes";
import UsersPage from "./pages/Users";
import SubsPage from "./pages/Subs";
import AuditPageView from "./pages/Audit";
import RevisionsPage from "./pages/Revisions";
import BackupPage from "./pages/Backup";
import LiveConnectionsPage from "./pages/LiveConnections";
import DevicesPage from "./pages/Devices";
import LogsPage from "./pages/Logs";
import TrafficPage from "./pages/Traffic";
import EgressPage from "./pages/Egress";
import PlaceholderPage from "./pages/Placeholder";
import SettingsPage from "./pages/Settings";

type Route =
  | "dashboard"
  | "servers"
  | "server-detail"
  | "egress"
  | "live-connections"
  | "devices"
  | "traffic"
  | "nodes"
  | "users"
  | "subs"
  | "revisions"
  | "audit"
  | "backup"
  | "logs"
  | "settings";

/** Routes folded into the Settings page as tabs (HYPE-103). */
const SETTINGS_TABS: Exclude<Route, "settings" | "server-detail">[] = [
  "revisions",
  "audit",
  "backup",
  "logs",
];

const NAV: { key: Route; label: string; icon: string; phase?: string }[] = [
  { key: "dashboard", label: "仪表盘", icon: "🏠" },
  { key: "servers", label: "服务器", icon: "🖧" },
  { key: "egress", label: "本机代理", icon: "🚪" },
  { key: "live-connections", label: "实时连接", icon: "📡" },
  { key: "devices", label: "设备", icon: "📱" },
  { key: "traffic", label: "流量统计", icon: "📊" },
  { key: "nodes", label: "节点", icon: "🔗" },
  { key: "users", label: "用户", icon: "👥" },
  { key: "subs", label: "订阅", icon: "📮" },
  { key: "settings", label: "设置", icon: "⚙️" },
];

function currentRoute(): Route {
  const h = location.hash.replace("#/", "");
  if (h.startsWith("servers/")) return "server-detail";
  if ((NAV as { key: string }[]).some((n) => n.key === h)) return h as Route;
  // HYPE-103: legacy deep links (#/revisions, #/audit, #/backup, #/logs)
  // still resolve — they now land on the matching Settings tab.
  if ((SETTINGS_TABS as string[]).includes(h)) return "settings";
  return "dashboard";
}

/** Extract the :id suffix of a #/servers/<id> hash, if present. */
function currentServerId(): string {
  const h = location.hash.replace("#/", "");
  return h.startsWith("servers/") ? decodeURIComponent(h.slice("servers/".length)) : "";
}

export default function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [username, setUsername] = useState<string | null>(null);
  const [route, setRoute] = useState<Route>(currentRoute());
  const [serverId, setServerId] = useState<string>(currentServerId());
  const [servers, setServers] = useState<{ id: string; name: string; type: string }[]>([]);

  // HYPE-103: a legacy #/revisions|#audit|#backup|#logs hash selects the
  // Settings page with that tab pre-opened; other hashes clear the tab.
  const settingsTabFromHash = (): string | null => {
    const h = location.hash.replace("#/", "");
    return (SETTINGS_TABS as string[]).includes(h) ? h : null;
  };
  const [settingsTab, setSettingsTab] = useState<string | null>(settingsTabFromHash);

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
      setRoute(currentRoute());
      setServerId(currentServerId());
      setSettingsTab(settingsTabFromHash());
      // A 401 anywhere redirects to #/login (see api.ts). Re-evaluate the
      // session so the shell swaps to the login view; this also catches
      // sessions that expire while the user is browsing. Setting the same
      // hash again fires no hashchange, so this cannot loop.
      if (location.hash.startsWith("#/login")) void refreshAuth();
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [refreshAuth]);

  useEffect(() => {
    if (!authed) return;
    api
      .servers()
      .then((list) => setServers(list.map((s) => ({ id: s.id, name: s.name, type: s.type }))))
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

  return (
    <div className="flex min-h-screen">
      {/* sidebar */}
      <aside className="sticky top-0 flex h-screen w-56 shrink-0 flex-col border-r border-zinc-800 bg-zinc-950">
        <div className="flex items-center gap-2 border-b border-zinc-800 px-5 py-4 font-semibold">
          <span className="text-xl">🍥</span>
          <span>Totoro Panel</span>
        </div>
        <nav className="flex-1 space-y-1 px-3 py-4">
          {NAV.map((n) => (
            <a
              key={n.key}
              href={`#/${n.key}`}
              className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm ${
                route === n.key
                  ? "bg-indigo-600/20 text-indigo-300"
                  : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
              }`}
            >
              <span className="w-5 text-center">{n.icon}</span>
              <span>{n.label}</span>
              {n.phase && (
                <span className="ml-auto rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-500">
                  {n.phase}
                </span>
              )}
            </a>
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
          {route === "server-detail" && serverId && <ServerDetail serverId={serverId} />}
          {route === "egress" && <EgressPage />}
          {route === "live-connections" && <LiveConnectionsPage servers={servers} />}
          {route === "devices" && <DevicesPage servers={servers} />}
          {route === "traffic" && <TrafficPage />}
          {route === "nodes" && <NodesPage />}
          {route === "users" && <UsersPage />}
          {route === "subs" && <SubsPage />}
          {route === "revisions" && <RevisionsPage />}
          {route === "audit" && <AuditPageView />}
          {route === "backup" && <BackupPage />}
          {route === "logs" && <LogsPage servers={servers} />}
          {route === "settings" && (
            <SettingsPage
              onChanged={refreshAuth}
              servers={servers}
              tab={settingsTab}
              onTabChange={setSettingsTab}
            />
          )}
        </ErrorBoundary>
      </main>
    </div>
  );
}
