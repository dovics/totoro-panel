import { useEffect, useMemo, useRef, useState } from "react";
import { api, type LiveSnapshot } from "../api";
import { fmtBytes, fmtRate } from "./LiveConnections";

/**
 * Local-proxy traffic insights (HYPE-105): consume the same per-server
 * live-connections stream (JSON poll + WS push) that 实时连接 uses, but
 * aggregate it the way a local proxy operator thinks:
 *   - 客户端视角: source IP + process, per-client rates/connections
 *   - 目标视角: destination host, per-host rates/connections
 */

type Bucket = {
  key: string;
  label: string;
  conns: number;
  upBps: number;
  downBps: number;
  upTotal: number;
  downTotal: number;
};

const WINDOW_MS = 10_000;

function bucketize(
  snapshot: LiveSnapshot,
  keyOf: (c: LiveSnapshot["connections"][number]) => string | null,
  labelOf: (c: LiveSnapshot["connections"][number]) => string,
): Bucket[] {
  const m = new Map<string, Bucket>();
  for (const c of snapshot.connections) {
    const k = keyOf(c);
    if (!k) continue;
    let b = m.get(k);
    if (!b) {
      b = { key: k, label: labelOf(c), conns: 0, upBps: 0, downBps: 0, upTotal: 0, downTotal: 0 };
      m.set(k, b);
    }
    b.conns += 1;
    b.upBps += c.upBps;
    b.downBps += c.downBps;
    b.upTotal += c.upTotal;
    b.downTotal += c.downTotal;
  }
  return [...m.values()].sort((a, b) => b.upBps + b.downBps - (a.upBps + a.downBps));
}

export default function LocalProxyInsights() {
  const [snap, setSnap] = useState<LiveSnapshot | null>(null);
  const [running, setRunning] = useState<boolean | null>(null);
  const [pollErr, setPollErr] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const wsRef = useRef<WebSocket | null>(null);
  const aliveRef = useRef(true);

  // supervisor state (running badge) + JSON snapshot baseline, 3s cadence
  useEffect(() => {
    aliveRef.current = true;
    const poll = async () => {
      try {
        const st = await api.egressStatus();
        if (!aliveRef.current) return;
        setRunning(st.running);
        const r = await api.liveConnections("local");
        if (!aliveRef.current) return;
        setSnap(r.snapshot);
        setPollErr(r.poll?.lastPollError ?? null);
      } catch {
        /* transient */
      }
    };
    void poll();
    const t = setInterval(poll, 3_000);
    return () => {
      aliveRef.current = false;
      clearInterval(t);
    };
  }, []);

  // WS push on top of the poll (same endpoint as 实时连接)
  useEffect(() => {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/api/ws/connections/local`);
    wsRef.current = ws;
    ws.onmessage = (ev) => {
      try {
        const frame = JSON.parse(ev.data as string) as { type?: string; snapshot?: LiveSnapshot };
        // ws-hub pushes {type:"connections", snapshot} on every ingest
        if (frame?.type === "connections" && frame.snapshot) setSnap(frame.snapshot);
      } catch {
        /* ignore bad frames */
      }
    };
    ws.onerror = () => ws.close();
    return () => {
      ws.close();
      wsRef.current = null;
    };
  }, []);

  // wall clock tick so durations stay live
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const clients = useMemo(() => (snap ? bucketize(snap, (c) => c.source, (c) => c.source) : []), [snap]);
  const processes = useMemo(
    () =>
      snap
        ? bucketize(
            snap,
            (c) => c.process ?? "",
            (c) => c.process || "未知进程",
          ).filter((b) => b.key !== "")
        : [],
    [snap],
  );
  const hosts = useMemo(
    () =>
      snap
        ? bucketize(
            snap,
            (c) => (c.destHost || c.dest.split(":")[0] || "").toLowerCase(),
            (c) => c.destHost || c.dest,
          ).filter((b) => b.key !== "")
        : [],
    [snap],
  );

  return (
    <div className="space-y-4">
      <div className="card flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-medium text-zinc-300">实时流量洞察</h2>
          {running === null ? (
            <span className="badge-gray">…</span>
          ) : running ? (
            <span className="badge-green">本机 sing-box 运行中</span>
          ) : (
            <span className="badge-gray">本机 sing-box 未运行</span>
          )}
          {snap && <span className="text-xs text-zinc-500">活跃连接 {snap.connections.length}</span>}
          {pollErr && running && (
            <span className="text-xs text-amber-400" title={pollErr}>
              {pollErr}
            </span>
          )}
        </div>
        <div className="flex items-baseline gap-3 font-mono text-sm">
          <span className="text-emerald-400">↑ {fmtRate(snap?.upBps ?? 0)}</span>
          <span className="text-sky-400">↓ {fmtRate(snap?.downBps ?? 0)}</span>
        </div>
      </div>

      {!running ? (
        <div className="card text-sm text-zinc-500">
          本机 sing-box 未运行，启动后这里会显示每个客户端/进程的实时速率与访问目标排行。
        </div>
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          <InsightTable
            title="客户端（来源 IP）"
            hint="哪台设备在用代理"
            rows={clients}
            emptyText="暂无客户端连接。"
          />
          <InsightTable
            title="客户端进程"
            hint="sing-box 需开启进程 sniffing 才能显示"
            rows={processes}
            emptyText="暂无进程信息（未启用 process sniffing 或客户端未提供）。"
          />
          <InsightTable
            title="访问目标（主机）"
            hint="代理正在访问哪些站点"
            rows={hosts}
            emptyText="暂无目标主机。"
            wide
          />
        </div>
      )}

      {snap && snap.connections.length > 0 && (
        <div className="card">
          <h3 className="mb-2 text-sm font-medium text-zinc-300">活跃连接明细（最近 {WINDOW_MS / 1000}s 窗口）</h3>
          <div className="max-h-72 overflow-y-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-zinc-500">
                <tr className="border-b border-zinc-800">
                  <th className="px-2 py-1.5 font-medium">客户端</th>
                  <th className="px-2 py-1.5 font-medium">进程</th>
                  <th className="px-2 py-1.5 font-medium">目标</th>
                  <th className="px-2 py-1.5 font-medium">链路</th>
                  <th className="px-2 py-1.5 text-right font-medium">速率</th>
                  <th className="px-2 py-1.5 text-right font-medium">累计</th>
                  <th className="px-2 py-1.5 text-right font-medium">已建立</th>
                </tr>
              </thead>
              <tbody>
                {snap.connections.slice(0, 50).map((c) => (
                  <tr key={c.id} className="border-b border-zinc-900 hover:bg-zinc-900/40">
                    <td className="px-2 py-1.5 font-mono text-zinc-300">{c.source}</td>
                    <td className="px-2 py-1.5 text-zinc-400">{c.process ?? "-"}</td>
                    <td className="max-w-72 truncate px-2 py-1.5 font-mono text-zinc-400" title={c.dest}>
                      {c.dest}
                    </td>
                    <td className="px-2 py-1.5 text-zinc-500">{c.chains.join(" → ") || c.inboundTag}</td>
                    <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono">
                      <span className="text-emerald-400">↑{fmtRate(c.upBps)}</span>{" "}
                      <span className="text-sky-400">↓{fmtRate(c.downBps)}</span>
                    </td>
                    <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono text-zinc-500">
                      ↑{fmtBytes(c.upTotal)} ↓{fmtBytes(c.downTotal)}
                    </td>
                    <td className="whitespace-nowrap px-2 py-1.5 text-right text-zinc-500">
                      {fmtDuration(c.start, now)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

function InsightTable({
  title,
  hint,
  rows,
  emptyText,
  wide,
}: {
  title: string;
  hint?: string;
  rows: Bucket[];
  emptyText: string;
  wide?: boolean;
}) {
  const max = Math.max(1, ...rows.map((r) => r.upBps + r.downBps));
  return (
    <div className={`card ${wide ? "xl:col-span-2" : ""}`}>
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-sm font-medium text-zinc-300">{title}</h3>
        {hint && <span className="text-xs text-zinc-600">{hint}</span>}
      </div>
      {rows.length === 0 ? (
        <div className="text-sm text-zinc-500">{emptyText}</div>
      ) : (
        <div className="space-y-1.5">
          {rows.slice(0, 12).map((r) => (
            <div key={r.key}>
              <div className="flex items-baseline justify-between gap-2 text-xs">
                <span className="truncate font-mono text-zinc-300" title={r.label}>
                  {r.label}
                  <span className="ml-2 text-zinc-600">{r.conns} 连接</span>
                </span>
                <span className="shrink-0 font-mono">
                  <span className="text-emerald-400">↑{fmtRate(r.upBps)}</span>{" "}
                  <span className="text-sky-400">↓{fmtRate(r.downBps)}</span>
                  <span className="ml-2 text-zinc-600">累计 ↑{fmtBytes(r.upTotal)} ↓{fmtBytes(r.downTotal)}</span>
                </span>
              </div>
              <div className="mt-0.5 h-1 overflow-hidden rounded bg-zinc-800">
                <div
                  className="h-full bg-indigo-500/70"
                  style={{ width: `${Math.round(((r.upBps + r.downBps) / max) * 100)}%` }}
                />
              </div>
            </div>
          ))}
          {rows.length > 12 && (
            <div className="pt-1 text-xs text-zinc-600">还有 {rows.length - 12} 个未显示…</div>
          )}
        </div>
      )}
    </div>
  );
}

function fmtDuration(startIso: string, nowMs: number): string {
  const ms = Math.max(0, nowMs - new Date(startIso).getTime());
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${m % 60}m`;
  return `${Math.floor(h / 24)}d${h % 24}h`;
}
