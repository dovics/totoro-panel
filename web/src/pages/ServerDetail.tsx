import { useEffect, useState } from "react";
import { api, type Server } from "../api";
import RemoteServerPage from "./RemoteServer";
import ServerNodesSection from "./ServerNodes";

/**
 * Detail route for a single SSH server (#/servers/:id). HYPE-110: the node
 * inventory moved here from the former top-level 节点 page — the detail page
 * now has two tabs:
 *   #/servers/:id         概览与部署 (status / metrics / import / deploy)
 *   #/servers/:id/nodes   节点 (inbound CRUD scoped to this server)
 */
export type ServerDetailTab = "overview" | "nodes";

const TABS: { key: ServerDetailTab; label: string }[] = [
  { key: "overview", label: "概览与部署" },
  { key: "nodes", label: "节点" },
];

export default function ServerDetail({ serverId, tab = "overview" }: { serverId: string; tab?: ServerDetailTab }) {
  const [server, setServer] = useState<Server | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api.servers().then(
      (list) => {
        if (!alive) return;
        const s = list.find((x) => x.id === serverId) ?? null;
        setServer(s);
        setError(s ? "" : "未找到该服务器，可能已被删除。");
        setLoading(false);
      },
      (e) => {
        if (!alive) return;
        setError((e as Error).message);
        setLoading(false);
      },
    );
    return () => {
      alive = false;
    };
  }, [serverId]);

  const switchTab = (t: ServerDetailTab) => {
    location.hash = t === "nodes" ? `#/servers/${encodeURIComponent(serverId)}/nodes` : `#/servers/${encodeURIComponent(serverId)}`;
  };

  return (
    <div className="space-y-4">
      <a href="#/servers" className="inline-block text-sm text-zinc-400 hover:text-zinc-200">
        ← 返回服务器列表
      </a>
      {error && <div className="card text-sm text-red-400">{error}</div>}
      {!error && loading && <div className="card text-zinc-500">加载中…</div>}
      {server && (
        <>
          <div className="flex gap-1 rounded-lg border border-zinc-800 bg-zinc-900/60 p-1">
            {TABS.map((t) => (
              <button
                key={t.key}
                onClick={() => switchTab(t.key)}
                className={`rounded-md px-3 py-1.5 text-sm ${
                  tab === t.key
                    ? "bg-indigo-600/30 text-indigo-200"
                    : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
          {tab === "nodes" ? (
            <ServerNodesSection key={server.id} server={server} />
          ) : (
            <RemoteServerPage key={server.id} server={server} />
          )}
        </>
      )}
    </div>
  );
}
