import { useEffect, useState } from "react";
import { api, type Server } from "../api";
import RemoteServerPage from "./RemoteServer";

/**
 * Detail route for a single SSH server (#/servers/:id). Loads the full row
 * and renders the remote management page (install / deploy / import /
 * metrics / backups). Kept separate from RemoteServerPage so the detail
 * component stays a pure function of its server prop.
 */
export default function ServerDetail({ serverId }: { serverId: string }) {
  const [server, setServer] = useState<Server | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api.servers(true).then(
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
      <a href="#/servers" className="inline-block text-sm text-zinc-400 hover:text-zinc-200">
        ← 返回服务器列表
      </a>
      {error && <div className="card text-sm text-red-400">{error}</div>}
      {!error && loading && <div className="card text-zinc-500">加载中…</div>}
      {server && <RemoteServerPage key={server.id} server={server} />}
    </div>
  );
}
