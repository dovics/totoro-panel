import { useCallback, useEffect, useState } from "react";
import { api, type RemoteOutput, type RemoteStatus, type Server, type ServerMetricsReply, type TunnelState } from "../api";
import { fmtBytes, fmtRate } from "./LiveConnections";
import { TunnelBadge } from "./Server";
import { ImportCard } from "../components/ImportCard";
import { DriftSyncCard } from "../components/DriftSyncCard";

/**
 * Remote server management (M2b-1): install sing-box, deploy the rendered
 * config over SSH, control the systemd service, inspect the on-host state.
 * Every button maps to an audited SSH pipeline on the panel backend.
 */

function OutputList({ outputs }: { outputs: RemoteOutput[] }) {
  return (
    <div className="space-y-1.5">
      {outputs.map((o, i) => (
        <div key={i} className="rounded-lg bg-zinc-950 p-2 font-mono text-xs">
          <div className={o.code === 0 ? "text-emerald-400" : "text-red-400"}>
            {o.code === 0 ? "✓" : "✗"} {o.name}
          </div>
          <div className="mt-1 text-zinc-500">$ {o.command}</div>
          {(o.stderr || o.stdout) && (
            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap text-zinc-400">
              {(o.stderr || o.stdout).trim()}
            </pre>
          )}
        </div>
      ))}
    </div>
  );
}

/** Server resource metrics (CPU/mem/disk/net) sampled over SSH /proc. */
function MetricsCard({ serverId }: { serverId: string }) {
  const [data, setData] = useState<ServerMetricsReply | null>(null);
  const [hours, setHours] = useState(24);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .serverMetrics(serverId, hours)
        .then((r) => alive && (setData(r), setError("")))
        .catch((e) => alive && setError((e as Error).message));
    load();
    const t = setInterval(load, 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [serverId, hours]);

  const s = data?.series ?? [];
  const last = s[s.length - 1];
  // sparkline path helpers
  const spark = (vals: number[], max: number, h = 40) => {
    if (vals.length < 2 || max <= 0) return null;
    const pts = vals
      .map((v, i) => `${(i / (vals.length - 1)) * 100},${h - (Math.min(v, max) / max) * h}`)
      .join(" ");
    return (
      <svg viewBox={`0 0 100 ${h}`} preserveAspectRatio="none" className="h-10 w-full">
        <polyline points={pts} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      </svg>
    );
  };

  return (
    <div className="card">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-zinc-300">服务器资源（SSH /proc 采样，每分钟）</h3>
        <select className="input w-auto" value={hours} onChange={(e) => setHours(Number(e.target.value))}>
          <option value={6}>近 6 小时</option>
          <option value={24}>近 24 小时</option>
          <option value={72}>近 3 天</option>
          <option value={168}>近 7 天</option>
        </select>
      </div>
      {error && <div className="text-sm text-red-400">{error}</div>}
      {!error && s.length === 0 && (
        <div className="py-4 text-center text-sm text-zinc-500">
          暂无采样数据；监控隧道建立后每分钟自动采集（保留 7 天）
        </div>
      )}
      {s.length > 0 && (
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <div>
            <div className="text-xs text-zinc-500">CPU（当前 {last?.cpuPercent != null && last.cpuPercent >= 0 ? `${last.cpuPercent.toFixed(0)}%` : "—"}）</div>
            <div className="text-indigo-400">{spark(s.map((p) => Math.max(0, p.cpuPercent)), 100) ?? <div className="py-3" />}</div>
          </div>
          <div>
            <div className="text-xs text-zinc-500">
              内存（当前 {last ? fmtBytes(last.memUsed) : "—"} / {last ? fmtBytes(last.memTotal) : "—"}）
            </div>
            <div className="text-emerald-400">{spark(s.map((p) => p.memUsed), Math.max(...s.map((p) => p.memTotal), 1)) ?? <div className="py-3" />}</div>
          </div>
          <div>
            <div className="text-xs text-zinc-500">
              磁盘（{last ? fmtBytes(last.diskUsed) : "—"} / {last ? fmtBytes(last.diskTotal) : "—"}）
            </div>
            <div className="text-amber-400">{spark(s.map((p) => p.diskUsed), Math.max(...s.map((p) => p.diskTotal), 1)) ?? <div className="py-3" />}</div>
          </div>
          <div>
            <div className="text-xs text-zinc-500">
              网络（当前 ↓{last ? fmtRate(last.netRxBps) : "—"} ↑{last ? fmtRate(last.netTxBps) : "—"}）
            </div>
            <div className="text-sky-400">{spark(s.map((p) => p.netRxBps + p.netTxBps), Math.max(...s.map((p) => p.netRxBps + p.netTxBps), 1)) ?? <div className="py-3" />}</div>
          </div>
        </div>
      )}
      {data?.lastSample.at && (
        <div className="mt-2 text-[10px] text-zinc-600">最近采样：{data.lastSample.at.replace("T", " ").slice(0, 16)} UTC</div>
      )}
    </div>
  );}

export default function RemoteServerPage({ server }: { server: Server }) {
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [tunnel, setTunnel] = useState<TunnelState | null>(null);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [outputs, setOutputs] = useState<RemoteOutput[] | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [backups, setBackups] = useState<{ file: string; mtime: string }[]>([]);

  const refreshTunnel = useCallback(async () => {
    try {
      const r = await api.tunnels();
      setTunnel(r.tunnels.find((t) => t.serverId === server.id) ?? null);
    } catch {
      /* ignore */
    }
  }, [server.id]);

  const refresh = useCallback(async () => {
    try {
      const st = await api.remoteStatus(server.id);
      setStatus(st);
      if (st.reachable && st.singbox?.configExists) {
        api.remoteBackups(server.id).then(setBackups).catch(() => setBackups([]));
      }
    } catch (err) {
      setStatus({ reachable: false, error: (err as Error).message });
    }
  }, [server.id]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    void refreshTunnel();
    const t = setInterval(() => void refreshTunnel(), 5000);
    return () => clearInterval(t);
  }, [refreshTunnel]);

  const doTunnelEnsure = () =>
    run("tunnel-ensure", async () => {
      const r = await api.tunnelEnsure(server.id);
      setMessage(
        r.ok
          ? { kind: "ok", text: `监控隧道已连接：本机 127.0.0.1:${r.state?.localPort} → 服务器 127.0.0.1:9090（断线自动重连）` }
          : { kind: "err", text: `监控隧道未能连接：${r.state?.lastError ?? "未知错误"}（将持续自动重试）` },
      );
    });

  const doTunnelStop = () =>
    run("tunnel-stop", async () => {
      await api.tunnelStop(server.id);
      setMessage({ kind: "ok", text: "监控隧道已关闭" });
    });

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setMessage(null);
    setOutputs(null);
    try {
      await fn();
    } catch (err) {
      setMessage({ kind: "err", text: (err as Error).message || "操作失败" });
    } finally {
      setBusy("");
      refresh();
    }
  };

  const doInstall = () =>
    run("install", async () => {
      const r = await api.remoteInstall(server.id);
      setOutputs(r.outputs);
      setMessage({ kind: "ok", text: `安装完成：sing-box ${r.version}` });
    });

  const doApply = () =>
    run("apply", async () => {
      const r = await api.remoteApply(server.id);
      setMessage({
        kind: "ok",
        text: `远程部署成功，配置已在服务器生效${r.revision ? `（快照 r${r.revision}）` : ""}${
          r.warnings.length ? `，警告：${r.warnings.join("；")}` : ""
        }`,
      });
    });

  const doStart = () =>
    run("start", async () => {
      await api.remoteStart(server.id);
      setMessage({ kind: "ok", text: "sing-box 服务已启动" });
    });

  const doStop = () =>
    run("stop", async () => {
      await api.remoteStop(server.id);
      setMessage({ kind: "ok", text: "sing-box 服务已停止" });
    });

  const doPreview = () =>
    run("preview", async () => {
      const r = await api.remoteConfig(server.id);
      setPreview(JSON.stringify(r.json, null, 2));
    });

  const sb = status?.singbox;

  return (
    <div className="space-y-4">
      {/* HYPE-109: drift notice + one-click sync (reuses the remote deploy
          pipeline; audit-logged). Sits right under the header so it is the
          first thing seen when the config is behind the panel's credentials. */}
      <DriftSyncCard serverId={server.id} onSynced={refresh} />
      <div className="card">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold">{server.name}</h2>
              {!status ? (
                <span className="badge-gray">查询中…</span>
              ) : status.reachable ? (
                <span className="badge-green">SSH 可达</span>
              ) : (
                <span className="badge-red">SSH 不可达</span>
              )}
              {sb?.installed && (
                <span className="badge-green">sing-box {sb.version}</span>
              )}
              {sb && !sb.installed && <span className="badge-amber">未安装 sing-box</span>}
              {sb?.serviceActive && <span className="badge-green">服务运行中</span>}
              {sb && sb.installed && !sb.serviceActive && (
                <span className="badge-red">服务未运行</span>
              )}
              <TunnelBadge tunnel={tunnel} />
            </div>
            <p className="mt-1 font-mono text-xs text-zinc-500">
              {server.username ?? "root"}@{server.host}:{server.port ?? 22} · 出口{" "}
              {server.publicHost}
            </p>
            {status?.system && (
              <p className="mt-1 text-xs text-zinc-500">
                内核 {status.system.kernel} · {status.system.cpu} · 内存{" "}
                {status.system.memory}
              </p>
            )}
            {sb?.configExists && sb.configMtime && (
              <p className="mt-1 text-xs text-zinc-500">
                远端配置更新于 {sb.configMtime}
              </p>
            )}
            {!status?.reachable && status?.error && (
              <p className="mt-2 rounded-lg bg-red-950/40 p-2 font-mono text-xs text-red-300">
                {status.error}
              </p>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            {tunnel ? (
              <button className="btn-ghost" onClick={doTunnelStop} disabled={busy !== ""}>
                关闭监控隧道
              </button>
            ) : (
              <button className="btn-ghost" onClick={doTunnelEnsure} disabled={busy !== ""}>
                开启监控隧道
              </button>
            )}
            <button className="btn-ghost" onClick={doPreview} disabled={busy !== "" || !sb?.configExists}>
              查看远端配置
            </button>
            <button className="btn-ghost" onClick={doStop} disabled={busy !== "" || !sb?.serviceActive}>
              停止服务
            </button>
            <button className="btn-ghost" onClick={doStart} disabled={busy !== "" || !sb?.installed}>
              启动服务
            </button>
            <button
              className="btn-ghost"
              onClick={doInstall}
              disabled={busy !== ""}
              title="幂等：已安装同版本时跳过下载，仅确保 systemd 单元与目录就绪"
            >
              {busy === "install" ? "安装中…" : "一键安装 sing-box"}
            </button>
            <button className="btn-primary" onClick={doApply} disabled={busy !== ""}>
              {busy === "apply" ? "部署中…" : "生成并远程部署"}
            </button>
          </div>
        </div>
      </div>

      {message && (
        <div
          className={`card break-all text-sm ${message.kind === "ok" ? "text-emerald-400" : "text-red-400"}`}
        >
          {message.text}
        </div>
      )}

      <MetricsCard serverId={server.id} />

      <ImportCard serverId={server.id} onImported={refresh} />

      {outputs && (
        <div className="card">
          <h3 className="mb-2 text-sm font-medium text-zinc-300">安装过程（SSH 命令与输出）</h3>
          <OutputList outputs={outputs} />
        </div>
      )}

      {backups.length > 0 && (
        <div className="card">
          <h3 className="mb-2 text-sm font-medium text-zinc-300">远端配置备份（部署时自动保留最近 5 份）</h3>
          <ul className="space-y-1 font-mono text-xs text-zinc-400">
            {backups.map((b) => (
              <li key={b.file}>
                {b.file} <span className="text-zinc-600">{b.mtime}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {preview && (
        <div className="card">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-medium text-zinc-300">
              远端 /etc/sing-box/config.json（凭证已脱敏）
            </h3>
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
        <h3 className="mb-2 font-medium text-zinc-300">远程部署管线</h3>
        <ol className="list-inside list-decimal space-y-1">
          <li>从数据库渲染该服务器的 sing-box 配置（仅启用中的入站与用户）</li>
          <li>SFTP 上传到远端临时文件 → 远端执行 <code className="text-zinc-300">sing-box check</code> 校验</li>
          <li>校验通过：备份当前配置（保留 5 份）→ 原子替换 /etc/sing-box/config.json</li>
          <li>systemctl restart → 健康检查（服务 active + Clash API 探活）</li>
          <li>任一步失败：不重启、远端保留现有配置，面板展示远端输出</li>
        </ol>
      </div>
    </div>
  );
}
