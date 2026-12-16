/**
 * RemoteServerPage inline components (HYPE-116 M4-1): the install step list
 * and the SSH-sampled resource metrics card used to live inside
 * pages/RemoteServer.tsx, pushing the file near 400 lines.
 */
import { useEffect, useState } from "react";
import { api, type RemoteOutput, type ServerMetricsReply } from "../api";
import { fmtBytes, fmtRate } from "../lib/format";
import { MiniTrend } from "./charts";

export function OutputList({ outputs }: { outputs: RemoteOutput[] }) {
  return (
    <div className="space-y-1.5">
      {outputs.map((o, i) => (
        <div key={i} className="rounded-lg bg-zinc-950 p-2 font-mono text-xs">
          <div className={o.code === 0 ? "text-emerald-400" : "text-red-400"}>
            {o.code === 0 ? "ok" : "failed"} · {o.name}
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
export function MetricsCard({ serverId }: { serverId: string }) {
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

  return (
    <div className="card">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-zinc-300">服务器资源（SSH /proc 采样，每分钟）</h3>
        <select className="input w-full sm:w-auto" value={hours} onChange={(e) => setHours(Number(e.target.value))}>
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
            <div className="text-indigo-400">
              {/* HYPE-114 M2-4: borderless polyline → MiniTrend with hover readout */}
              <MiniTrend id="cpu" ariaLabel="CPU 使用率曲线" color="var(--chart-cpu)" values={s.map((p) => Math.max(0, p.cpuPercent))} formatValue={(v) => `${v.toFixed(0)}%`} />
            </div>
          </div>
          <div>
            <div className="text-xs text-zinc-500">
              内存（当前 {last ? fmtBytes(last.memUsed) : "—"} / {last ? fmtBytes(last.memTotal) : "—"}）
            </div>
            <div className="text-emerald-400">
              <MiniTrend id="mem" ariaLabel="内存使用曲线" color="var(--chart-mem)" values={s.map((p) => p.memUsed)} formatValue={fmtBytes} />
            </div>
          </div>
          <div>
            <div className="text-xs text-zinc-500">
              磁盘（{last ? fmtBytes(last.diskUsed) : "—"} / {last ? fmtBytes(last.diskTotal) : "—"}）
            </div>
            <div className="text-amber-400">
              <MiniTrend id="disk" ariaLabel="磁盘用量曲线" color="var(--chart-disk)" values={s.map((p) => p.diskUsed)} formatValue={fmtBytes} />
            </div>
          </div>
          <div>
            <div className="text-xs text-zinc-500">
              网络（当前 ↓{last ? fmtRate(last.netRxBps) : "—"} ↑{last ? fmtRate(last.netTxBps) : "—"}）
            </div>
            <div className="text-sky-400">
              <MiniTrend id="net" ariaLabel="网络吞吐曲线" color="var(--chart-net)" values={s.map((p) => p.netRxBps + p.netTxBps)} formatValue={fmtRate} />
            </div>
          </div>
        </div>
      )}
      {data?.lastSample.at && (
        <div className="mt-2 text-[10px] text-zinc-600">最近采样：{data.lastSample.at.replace("T", " ").slice(0, 16)} UTC</div>
      )}
    </div>
  );
}
