import { useEffect, useState } from "react";
import { api, type Server } from "../api";
import RemoteServerPage from "./RemoteServer";
import ServerNodesSection from "./ServerNodes";
import { Skeleton } from "../components/ui";

/**
 * Detail route for a single SSH server (#/servers/:id). HYPE-113: overview
 * and nodes are stacked in one page — no tabs; the former #/servers/:id/nodes
 * hash also lands here and simply shows the same combined view.
 *
 * Sections:
 *  1. 概览与部署 (status / metrics / import / deploy)
 *  2. 节点 (inbound CRUD scoped to this server, with drift + membership)
 */
export default function ServerDetail({ serverId }: { serverId: string }) {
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

  return (
    <div className="space-y-4">
      <a href="#/servers" className="inline-flex min-h-10 items-center text-sm text-zinc-400 hover:text-zinc-200">
        ← 返回服务器列表
      </a>
      {error && <div className="card text-sm text-red-400">{error}</div>}
      {!error && loading && (
        <div className="card space-y-2">
          {/* HYPE-116 M4-2: skeleton instead of the bare 加载中… line */}
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      )}
      {server && (
        <>
          <section id="overview">
            <h2 className="mb-3 text-lg font-semibold">概览与部署 — {server.name}</h2>
            <RemoteServerPage key={server.id} server={server} />
          </section>
          <section id="nodes" className="pt-2">
            <ServerNodesSection key={server.id} server={server} />
          </section>
        </>
      )}
    </div>
  );
}
