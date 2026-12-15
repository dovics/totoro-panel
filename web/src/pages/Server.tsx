import { useCallback, useEffect, useState } from "react";
import { api, type ConfigState, type Server, type TunnelState } from "../api";
import RemoteServerPage from "./RemoteServer";
import { DriftSyncCard } from "../components/DriftSyncCard";

const TUNNEL_BADGE: Record<string, { cls: string; label: string }> = {
  connected: { cls: "badge-green", label: "监控隧道已连接" },
  connecting: { cls: "badge-amber", label: "监控隧道连接中" },
  reconnecting: { cls: "badge-amber", label: "监控隧道重连中" },
  error: { cls: "badge-red", label: "监控隧道错误" },
};

export function TunnelBadge({ tunnel }: { tunnel: TunnelState | null | undefined }) {
  if (!tunnel) return <span className="badge-gray">监控未开启</span>;
  const b = TUNNEL_BADGE[tunnel.status] ?? { cls: "badge-gray", label: tunnel.status };
  return (
    <span className={b.cls} title={tunnel.lastError ?? undefined}>
      {b.label}
    </span>
  );
}

export default function ServerPage() {
  const [servers, setServers] = useState<Server[]>([]);
  const [states, setStates] = useState<Record<string, ConfigState>>({});
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const list = await api.servers();
    setServers(list);
    const next: Record<string, ConfigState> = {};
    for (const s of list) {
      try {
        next[s.id] = await api.configState(s.id);
      } catch {
        /* server not applied yet */
      }
    }
    setStates(next);
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // HYPE-106: the local instance is a fixed runtime id — it never appears
  // in the servers API response anymore.
  const local = servers.find((s) => s.id === "local");
  const remote = servers;

  // ... existing local controls below; remote servers render dedicated pages

  const doApply = async () => {
    if (!local) return;
    setBusy("apply");
    setMessage(null);
    try {
      const r = await api.apply(local.id);
      if (r.ok) {
        setMessage({
          kind: "ok",
          text: `应用成功${r.warnings.length ? "（含警告：" + r.warnings.join("；") + "）" : ""}`,
        });
      }
    } catch (err) {
      const e = err as Error & { status?: number };
      setMessage({ kind: "err", text: e.message || "应用失败" });
    } finally {
      setBusy("");
      refresh();
    }
  };

  const doStart = async () => {
    if (!local) return;
    setBusy("start");
    try {
      await api.startServer(local.id);
    } catch (err) {
      setMessage({ kind: "err", text: (err as Error).message });
    } finally {
      setBusy("");
      refresh();
    }
  };

  const doStop = async () => {
    if (!local) return;
    setBusy("stop");
    try {
      await api.stopServer(local.id);
    } finally {
      setBusy("");
      refresh();
    }
  };

  const doPreview = async () => {
    if (!local) return;
    setBusy("preview");
    try {
      const r = await api.configPreview(local.id);
      setPreview(JSON.stringify(r.json, null, 2));
    } catch (err) {
      setPreview("渲染失败：" + (err as Error).message);
    } finally {
      setBusy("");
    }
  };

  if (!local && remote.length === 0) {
    return <div className="card text-zinc-400">没有服务器记录。</div>;
  }

  if (!local) {
    return (
      <div className="space-y-6">
        {remote.map((s) => (
          <RemoteServerPage key={s.id} server={s} />
        ))}
      </div>
    );
  }

  const st = states[local.id];
  const runtimeRunning = st?.runtime?.running ?? false;

  return (
    <div className="space-y-6">
      {remote.map((s) => (
        <RemoteServerPage key={s.id} server={s} />
      ))}

      <div className="space-y-4">
      {/* HYPE-109: drift notice + one-click sync for the local instance. */}
      {local && <DriftSyncCard serverId={local.id} onSynced={refresh} />}
      <div className="card">
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-semibold">{local.name}</h2>
              <span className={runtimeRunning ? "badge-green" : "badge-gray"}>
                {runtimeRunning ? "运行中" : "未运行"}
              </span>
              {st?.status === "ok" && <span className="badge-green">配置已应用</span>}
              {st?.status === "failed" && <span className="badge-red">上次应用失败</span>}
            </div>
            <p className="mt-1 text-sm text-zinc-500">
              类型：本地实例（local） · 管理接口 127.0.0.1 · Clash API 9090 / V2Ray API 10085
            </p>
            {st?.lastError && (
              <p className="mt-2 rounded-lg bg-red-950/40 p-2 font-mono text-xs text-red-300">
                {st.lastError}
              </p>
            )}
          </div>
          <div className="flex shrink-0 gap-2">
            <button className="btn-ghost" onClick={doPreview} disabled={busy !== ""}>
              预览配置
            </button>
            <button className="btn-ghost" onClick={doStop} disabled={busy !== "" || !runtimeRunning}>
              停止
            </button>
            <button className="btn-ghost" onClick={doStart} disabled={busy !== ""}>
              启动
            </button>
            <button className="btn-primary" onClick={doApply} disabled={busy !== ""}>
              {busy === "apply" ? "应用中…" : "生成并应用配置"}
            </button>
          </div>
        </div>
      </div>

      {message && (
        <div
          className={`card text-sm ${message.kind === "ok" ? "text-emerald-400" : "text-red-400"}`}
        >
          {message.text}
        </div>
      )}

      {message?.kind === "ok" && (
        <div className="card text-xs text-zinc-500">
          本次应用已生成配置快照，可在{" "}
          <a href="#/settings/revisions" className="text-indigo-400 hover:underline">配置快照与回滚</a>{" "}
          页查看版本、diff 或一键回滚。
        </div>
      )}

      {preview && (
        <div className="card">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-medium text-zinc-300">配置预览（渲染结果，未应用）</h3>
            <button className="btn-ghost" onClick={() => setPreview(null)}>
              关闭
            </button>
          </div>
          <pre className="max-h-96 overflow-auto rounded-lg bg-zinc-950 p-3 text-xs leading-relaxed text-zinc-300">
            {preview}
          </pre>
        </div>
      )}

      <div className="card text-sm text-zinc-400">
        <h3 className="mb-2 font-medium text-zinc-300">应用管线说明</h3>
        <ol className="list-inside list-decimal space-y-1">
          <li>从数据库渲染 sing-box 配置（仅包含启用中的入站与用户）</li>
          <li>
            <code className="text-zinc-300">sing-box check</code> 校验候选配置 —— 失败则不落盘、不重启
          </li>
          <li>原子替换 data/configs/{local.id}/config.json</li>
          <li>重启本机 sing-box 托管进程并探活</li>
        </ol>
      </div>
      </div>{/* end local section */}
    </div>
  );
}
