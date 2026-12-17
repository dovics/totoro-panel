import { useMemo, useState } from "react";
import LiveConnectionsPage from "./LiveConnections";
import TrafficPage from "./Traffic";

/**
 * 运营监控 (HYPE-110): live connections and traffic statistics share one
 * page. The top strip carries the shared instance filter; each tab renders
 * its existing page body. Hash-addressed as #/monitor/live and
 * #/monitor/traffic; legacy #/live-connections and #/traffic redirect here
 * (App.tsx).
 */

export type MonitorTab = "live" | "traffic";

/** Resolve #/monitor, #/monitor/live, #/monitor/traffic (and legacy hashes) to a tab. */
export function monitorTabFromHash(hash: string): MonitorTab | null {
  switch (hash) {
    case "monitor":
    case "monitor/live":
    case "live-connections":
      return "live";
    case "monitor/traffic":
    case "traffic":
      return "traffic";
    default:
      return null;
  }
}

const TABS: { key: MonitorTab; label: string }[] = [
  { key: "live", label: "实时连接" },
  { key: "traffic", label: "流量统计" },
];

export default function MonitorPage({
  servers,
  tab: tabFromApp,
}: {
  servers: { id: string; name: string; type: string }[];
  /** App resolves the tab from the hash; switching updates the hash. */
  tab: MonitorTab;
}) {
  const tab = tabFromApp;
  // Shared instance filter: "" = all SSH instances where the view supports it.
  const [serverId, setServerId] = useState("");
  // HYPE-116 M4-4: the per-tab toolbars (filter / range / quota check /
  // tunnel reconnect) are hoisted into this one strip — each tab used to
  // render its own second toolbar row under the shared one. Actions travel
  // down as incrementing signals the child pages watch via useEffect.
  const [filter, setFilter] = useState("");
  const [days, setDays] = useState(7);
  const [enforceSignal, setEnforceSignal] = useState(0);
  const [reconnectSignal, setReconnectSignal] = useState(0);
  const sshServers = useMemo(() => servers.filter((s) => s.type === "ssh"), [servers]);

  const switchTab = (t: MonitorTab) => {
    location.hash = `#/monitor/${t}`;
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-1 rounded-lg border border-zinc-800 bg-zinc-900/60 p-1">
          {TABS.map((t) => (
            <button
              key={t.key}
              onClick={() => switchTab(t.key)}
              className={`inline-flex min-h-10 items-center rounded-md px-3 text-sm ${
                tab === t.key
                  ? "bg-indigo-600/30 text-indigo-200"
                  : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {tab === "live" && (
            <input
              className="input w-full sm:w-56"
              placeholder="过滤 IP / 域名 / 节点…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          )}
          {tab === "traffic" && (
            <select className="input w-auto" value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value={7}>近 7 天</option>
              <option value={30}>近 30 天</option>
              <option value={90}>近 90 天</option>
            </select>
          )}
          <label className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
            实例
            <select
              className="input w-full sm:w-52"
              value={serverId}
              onChange={(e) => setServerId(e.target.value)}
            >
              <option value="">全部实例</option>
              {sshServers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          {tab === "traffic" && (
            <button className="btn-ghost" onClick={() => setEnforceSignal((v) => v + 1)}>
              立即检查配额
            </button>
          )}
          {tab === "live" && (
            <button
              className="btn-ghost"
              onClick={() => setReconnectSignal((v) => v + 1)}
              title="重建 SSH 监控隧道"
            >
              重连隧道
            </button>
          )}
        </div>
      </div>

      {tab === "live" ? (
        <LiveConnectionsPage
          servers={servers}
          fixedServerId={serverId || null}
          embedded
          toolbar={false}
          filter={filter}
          onFilterChange={setFilter}
          reconnectSignal={reconnectSignal}
        />
      ) : (
        <TrafficPage
          serverId={serverId || null}
          embedded
          toolbar={false}
          days={days}
          onDaysChange={setDays}
          enforceSignal={enforceSignal}
        />
      )}
    </div>
  );
}
