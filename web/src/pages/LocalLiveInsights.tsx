import { useEffect, useMemo, useState } from "react";
import { api, type LiveConnection, type LiveConnectionsReply } from "../api";
import { fmtBytes, fmtRate } from "./LiveConnections";

/**
 * 本机实时流量洞察 (HYPE-105): realtime traffic view of the panel machine's
 * own sing-box instance, read from its loopback Clash API via the existing
 * /connections poller. Host / IP / process granularity only — never URLs.
 */

type InsightRow = {
  key: string;
  label: string;
  /** process name (indigo) vs plain IP/host */
  isProcess: boolean;
  conns: number;
  upBps: number;
  downBps: number;
};

const TOP_N = 10;

/** Client label: process name for local traffic, IP for remote sources. */
function clientRow(c: LiveConnection): InsightRow {
  const proc = c.process?.trim();
  if (proc) {
    return { key: `p:${proc}`, label: proc, isProcess: true, conns: 1, upBps: c.upBps, downBps: c.downBps };
  }
  return { key: `ip:${c.source}`, label: c.source, isProcess: false, conns: 1, upBps: c.upBps, downBps: c.downBps };
}

/** Destination at host granularity: host first, bare IP:port fallback. */
function targetOf(c: LiveConnection): string {
  const d = c.dest;
  const colon = d.lastIndexOf(":");
  if (colon === -1) return d;
  const hostPart = d.slice(0, colon);
  return hostPart || d;
}

function topN(map: Map<string, InsightRow>, n: number): InsightRow[] {
  return [...map.values()]
    .sort((a, b) => b.conns - a.conns || b.upBps + b.downBps - (a.upBps + a.downBps))
    .slice(0, n);
}

function InsightTable({
  title,
  rows,
  empty,
  firstHeader,
}: {
  title: string;
  rows: InsightRow[];
  empty: string;
  firstHeader: string;
}) {
  return (
    <div>
      <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-zinc-500">{title}</h3>
      {rows.length === 0 ? (
        <div className="rounded-lg bg-zinc-900/60 px-3 py-4 text-center text-xs text-zinc-600">{empty}</div>
      ) : (
        <table className="w-full text-left text-xs">
          <thead className="text-zinc-500">
            <tr className="border-b border-zinc-800">
              <th className="py-1.5 pr-3 font-medium">{firstHeader}</th>
              <th className="py-1.5 pr-3 text-right font-medium">连接</th>
              <th className="py-1.5 pr-3 text-right font-medium">上行</th>
              <th className="py-1.5 text-right font-medium">下行</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className="border-b border-zinc-800/60 last:border-0">
                <td className="max-w-52 truncate py-1.5 pr-3 font-mono text-zinc-300" title={r.label}>
                  {r.isProcess ? <span className="text-indigo-300">{r.label}</span> : r.label}
                </td>
                <td className="py-1.5 pr-3 text-right font-mono text-zinc-400">{r.conns}</td>
                <td className="py-1.5 pr-3 text-right font-mono text-emerald-400">{fmtRate(r.upBps)}</td>
                <td className="py-1.5 text-right font-mono text-sky-400">{fmtRate(r.downBps)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export default function LocalLiveInsights() {
  const [data, setData] = useState<LiveConnectionsReply | null>(null);
  const [failed, setFailed] = useState(false);
  const [showConns, setShowConns] = useState(false);

  // JSON polling every 2s — same pattern as the 实时连接 page. The local
  // instance has no SSH tunnel, so the snapshot comes from the loopback
  // Clash API via the panel's always-on local poller.
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const loop = async () => {
      try {
        const r = await api.liveConnections("local");
        if (alive) {
          setData(r);
          setFailed(false);
        }
      } catch {
        if (alive) setFailed(true);
      }
      if (alive) timer = setTimeout(loop, 2000);
    };
    void loop();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, []);

  const snapshot = data?.snapshot ?? null;
  const conns = snapshot?.connections ?? [];

  const clients = useMemo(() => {
    const m = new Map<string, InsightRow>();
    for (const c of conns) {
      const row = clientRow(c);
      const cur = m.get(row.key);
      if (cur) {
        cur.conns += 1;
        cur.upBps += c.upBps;
        cur.downBps += c.downBps;
      } else {
        m.set(row.key, { ...row });
      }
    }
    return topN(m, TOP_N);
  }, [conns]);

  const targets = useMemo(() => {
    const m = new Map<string, InsightRow>();
    for (const c of conns) {
      const host = targetOf(c);
      const cur = m.get(host);
      if (cur) {
        cur.conns += 1;
        cur.upBps += c.upBps;
        cur.downBps += c.downBps;
      } else {
        m.set(host, { key: host, label: host, isProcess: false, conns: 1, upBps: c.upBps, downBps: c.downBps });
      }
    }
    return topN(m, TOP_N);
  }, [conns]);

  const pollOk = data?.poll?.lastOkAt ?? null;
  // 空态：本机 sing-box 未运行（poller 从未成功拉到快照）
  const notRunning = !snapshot && (failed || (!pollOk && !!data?.poll?.lastPollError));

  return (
    <div className="card space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium text-zinc-300">实时流量</h2>
        <div className="flex items-center gap-2 text-xs">
          {snapshot && (
            <span className="badge-green">sing-box 运行中</span>
          )}
          {notRunning && <span className="badge-gray">本机 sing-box 未运行</span>}
        </div>
      </div>

      {notRunning && (
        <div className="rounded-lg bg-zinc-900/60 px-3 py-6 text-center text-sm text-zinc-500">
          无法获取（本机 sing-box 未运行）
        </div>
      )}

      {!snapshot && !notRunning && (
        <div className="rounded-lg bg-zinc-900/60 px-3 py-6 text-center text-sm text-zinc-500">
          正在连接本机 Clash API…
        </div>
      )}

      {snapshot && (
        <>
          {/* 连接概览 */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="rounded-lg bg-zinc-900/60 p-3">
              <div className="text-xl font-semibold">{conns.length}</div>
              <div className="mt-0.5 text-xs text-zinc-500">活跃连接</div>
            </div>
            <div className="rounded-lg bg-zinc-900/60 p-3">
              <div className="text-xl font-semibold text-emerald-400">↑ {fmtRate(snapshot.upBps)}</div>
              <div className="mt-0.5 text-xs text-zinc-500">总上行速率</div>
            </div>
            <div className="rounded-lg bg-zinc-900/60 p-3">
              <div className="text-xl font-semibold text-sky-400">↓ {fmtRate(snapshot.downBps)}</div>
              <div className="mt-0.5 text-xs text-zinc-500">总下载速率</div>
            </div>
            <div className="rounded-lg bg-zinc-900/60 p-3">
              <div className="text-xl font-semibold">
                {fmtBytes(snapshot.downloadTotal)} / {fmtBytes(snapshot.uploadTotal)}
              </div>
              <div className="mt-0.5 text-xs text-zinc-500">累计 ↓/↑（本次运行）</div>
            </div>
          </div>

          {/* 客户端 / 目标 TOP 榜 */}
          <div className="grid gap-5 lg:grid-cols-2">
            <InsightTable
              title={`客户端 TOP ${TOP_N}`}
              rows={clients}
              empty="暂无活跃客户端。"
              firstHeader="客户端"
            />
            <InsightTable
              title={`访问目标 TOP ${TOP_N}`}
              rows={targets}
              empty="暂无访问记录。"
              firstHeader="目标（host）"
            />
          </div>

          {/* 活跃连接明细（可折叠，host 级粒度） */}
          <div>
            <button
              className="text-xs text-indigo-400 hover:underline"
              onClick={() => setShowConns((v) => !v)}
            >
              {showConns ? "收起连接明细 ▲" : `展开连接明细（${conns.length}）▼`}
            </button>
            {showConns && (
              <div className="mt-2 max-h-80 overflow-auto rounded-lg border border-zinc-800">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-zinc-900 text-zinc-500">
                    <tr className="border-b border-zinc-800">
                      <th className="py-1.5 pr-3 font-medium">客户端</th>
                      <th className="py-1.5 pr-3 font-medium">目标</th>
                      <th className="py-1.5 pr-3 font-medium">协议</th>
                      <th className="py-1.5 pr-3 font-medium">出口链</th>
                      <th className="py-1.5 pr-3 text-right font-medium">上行</th>
                      <th className="py-1.5 text-right font-medium">下行</th>
                    </tr>
                  </thead>
                  <tbody>
                    {conns.length === 0 && (
                      <tr>
                        <td colSpan={6} className="py-4 text-center text-zinc-500">
                          暂无活跃连接。
                        </td>
                      </tr>
                    )}
                    {conns.map((c) => (
                      <tr key={c.id} className="border-b border-zinc-800/60 last:border-0">
                        <td className="py-1.5 pr-3 font-mono text-zinc-300">
                          {c.process ? <span className="text-indigo-300">{c.process}</span> : c.source}
                        </td>
                        <td className="max-w-52 truncate py-1.5 pr-3 font-mono text-zinc-300" title={c.dest}>
                          {c.dest}
                        </td>
                        <td className="py-1.5 pr-3 text-zinc-500">{c.network}</td>
                        <td className="max-w-40 truncate py-1.5 pr-3 font-mono text-xs text-zinc-400">
                          {c.chains.join(" → ") || "-"}
                        </td>
                        <td className="py-1.5 pr-3 text-right font-mono text-emerald-400">{fmtRate(c.upBps)}</td>
                        <td className="py-1.5 text-right font-mono text-sky-400">{fmtRate(c.downBps)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <p className="text-xs text-zinc-600">
            数据来自本机 sing-box Clash API（仅 127.0.0.1 可达），每 2 秒刷新；仅展示 host / IP / 进程粒度，不含 URL 路径。
          </p>
        </>
      )}
    </div>
  );
}
