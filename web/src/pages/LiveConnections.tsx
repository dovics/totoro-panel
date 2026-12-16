import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type LiveConnection, type LiveConnectionsReply } from "../api";

/**
 * Realtime connection viewer (M3-1): every active connection on the
 * selected server — source device, destination, per-connection rates,
 * duration and the outbound chain. Supports filtering and killing a
 * connection (audited DELETE through the panel → SSH tunnel → Clash API).
 */

export function fmtRate(bps: number): string {
  if (!bps || bps < 1) return "0 B/s";
  const units = ["B/s", "KB/s", "MB/s", "GB/s"];
  let v = bps;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function fmtBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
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

const TUNNEL_BADGE: Record<string, { cls: string; label: string }> = {
  connected: { cls: "badge-green", label: "隧道已连接" },
  connecting: { cls: "badge-amber", label: "隧道连接中" },
  reconnecting: { cls: "badge-amber", label: "隧道重连中" },
  error: { cls: "badge-red", label: "隧道错误" },
};

export default function LiveConnectionsPage({
  servers,
  fixedServerId = null,
  embedded = false,
}: {
  servers: { id: string; name: string; type: string }[];
  /** HYPE-110: when embedded in 运营监控, the instance selector lives in the
   *  shared filter strip; null falls back to the first SSH server. */
  fixedServerId?: string | null;
  /** Hide the page header (title + tunnel badge) when embedded. */
  embedded?: boolean;
}) {
  const sshServers = useMemo(() => servers.filter((s) => s.type === "ssh"), [servers]);
  const [serverId, setServerId] = useState<string>(fixedServerId ?? "");
  const [data, setData] = useState<LiveConnectionsReply | null>(null);
  const [filter, setFilter] = useState("");
  const [busyConn, setBusyConn] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const wsRef = useRef<WebSocket | null>(null);

  const activeId = fixedServerId || serverId || sshServers[0]?.id || "";

  const ensure = useCallback(
    async (id: string) => {
      try {
        const r = await api.tunnelEnsure(id);
        if (r.ok) return;
      } catch {
        /* fall through to polling the status */
      }
    },
    [],
  );

  // JSON polling as the baseline data path (WS upgrades on top when open).
  useEffect(() => {
    if (!activeId) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const loop = async () => {
      try {
        const r = await api.liveConnections(activeId);
        if (alive) setData(r);
      } catch {
        /* transient */
      }
      if (alive) timer = setTimeout(loop, 2000);
    };
    void loop();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [activeId]);

  // WS stream: near-realtime frames (overrides the 2s polling cadence).
  useEffect(() => {
    if (!activeId) return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/api/ws/connections/${encodeURIComponent(activeId)}`);
    wsRef.current = ws;
    ws.onmessage = (ev) => {
      try {
        const frame = JSON.parse(ev.data as string);
        if (frame?.type === "connections") setData(frame as LiveConnectionsReply);
      } catch {
        /* ignore bad frames */
      }
    };
    ws.onerror = () => ws.close();
    return () => {
      ws.close();
      wsRef.current = null;
    };
  }, [activeId]);

  // Trigger tunnel ensure once per server selection.
  useEffect(() => {
    if (activeId) void ensure(activeId);
  }, [activeId, ensure]);

  // Re-render durations every second.
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);

  const snapshot = data?.snapshot ?? null;
  const nowMs = useMemo(() => Date.now(), [tick]);

  const conns = useMemo(() => {
    const list: LiveConnection[] = snapshot?.connections ?? [];
    if (!filter.trim()) return list;
    const q = filter.trim().toLowerCase();
    return list.filter(
      (c) =>
        c.source.toLowerCase().includes(q) ||
        c.dest.toLowerCase().includes(q) ||
        c.inboundTag.toLowerCase().includes(q) ||
        c.chains.join(">").toLowerCase().includes(q),
    );
  }, [snapshot, filter]);

  const kill = async (conn: LiveConnection) => {
    setBusyConn(conn.id);
    try {
      await api.killConnection(activeId, conn.id);
      // the next poll frame will drop it; force a quick refresh too
      const r = await api.liveConnections(activeId);
      setData(r);
    } finally {
      setBusyConn(null);
    }
  };

  const tunnel = data?.tunnel;
  const badge = tunnel ? TUNNEL_BADGE[tunnel.status] ?? { cls: "badge-gray", label: tunnel.status } : null;

  return (
    <div className="space-y-4">
      {!embedded && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <h1 className="text-lg font-semibold">实时连接</h1>
              {badge && <span className={badge.cls}>{badge.label}</span>}
              {tunnel?.lastError && (
                <span className="max-w-full truncate text-xs text-red-400" title={tunnel.lastError}>
                  {tunnel.lastError}
                </span>
              )}
            </div>
            <button
              className="btn-ghost"
              onClick={() => activeId && void ensure(activeId)}
              title="重建 SSH 监控隧道"
            >
              重连隧道
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            <select
              className="input w-full sm:w-52"
              value={activeId}
              onChange={(e) => setServerId(e.target.value)}
            >
              {sshServers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <input
              className="input w-full sm:w-56"
              placeholder="过滤 IP / 域名 / 节点…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
        </div>
      )}
      {embedded && (
        <div className="flex flex-wrap items-center gap-3">
          {badge && <span className={badge.cls}>{badge.label}</span>}
          {tunnel?.lastError && (
            <span className="max-w-full truncate text-xs text-red-400" title={tunnel.lastError}>
              {tunnel.lastError}
            </span>
          )}
          <input
            className="input w-full sm:w-56"
            placeholder="过滤 IP / 域名 / 节点…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <button
            className="btn-ghost"
            onClick={() => activeId && void ensure(activeId)}
            title="重建 SSH 监控隧道"
          >
            重连隧道
          </button>
        </div>
      )}

      {snapshot && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <div className="card">
            <div className="text-2xl font-semibold">{conns.length}</div>
            <div className="mt-1 text-xs text-zinc-500">活跃连接{filter ? "（已过滤）" : ""}</div>
          </div>
          <div className="card">
            <div className="text-2xl font-semibold">{snapshot.devices.filter((d) => d.online).length}</div>
            <div className="mt-1 text-xs text-zinc-500">在线设备</div>
          </div>
          <div className="card">
            <div className="text-2xl font-semibold text-emerald-400">↑ {fmtRate(snapshot.upBps)}</div>
            <div className="mt-1 text-xs text-zinc-500">总上传速率</div>
          </div>
          <div className="card">
            <div className="text-2xl font-semibold text-sky-400">↓ {fmtRate(snapshot.downBps)}</div>
            <div className="mt-1 text-xs text-zinc-500">总下载速率</div>
          </div>
        </div>
      )}

      {!snapshot && (
        <div className="card text-sm text-zinc-500">
          {tunnel?.status === "connected"
            ? "隧道已连接，等待第一次连接快照…（需要客户端正在通过该服务器代理流量）"
            : tunnel?.lastError
              ? `隧道未连接：${tunnel.lastError}`
              : "正在建立 SSH 监控隧道…"}
        </div>
      )}

      {snapshot && (
        <div className="card overflow-x-auto">
          <table className="w-full text-left text-xs">
            {/* HYPE-115 M3-3: high-frequency live table keeps the full column
                set under horizontal scroll on small screens; the source column
                stays sticky so rows remain identifiable while scrolling. */}
            <thead className="text-zinc-500">
              <tr className="border-b border-zinc-800">
                <th className="sticky left-0 z-10 bg-zinc-900 py-2 pr-3 font-medium">来源设备</th>
                <th className="py-2 pr-3 font-medium">目标</th>
                <th className="hidden py-2 pr-3 font-medium sm:table-cell">协议</th>
                <th className="hidden py-2 pr-3 font-medium md:table-cell">入站</th>
                <th className="hidden py-2 pr-3 font-medium lg:table-cell">出口链</th>
                <th className="py-2 pr-3 text-right font-medium">上行</th>
                <th className="py-2 pr-3 text-right font-medium">下行</th>
                <th className="hidden py-2 pr-3 text-right font-medium md:table-cell">累计 ↑/↓</th>
                <th className="hidden py-2 pr-3 text-right font-medium sm:table-cell">已建立</th>
                <th className="py-2 pr-3 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {conns.length === 0 && (
                <tr>
                  <td colSpan={10} className="py-6 text-center text-zinc-500">
                    {filter ? "没有匹配的连接。" : "暂无活跃连接。"}
                  </td>
                </tr>
              )}
              {conns.map((c) => (
                <tr key={c.id} className="border-b border-zinc-800/60 last:border-0">
                  <td className="sticky left-0 z-10 bg-zinc-900 py-1.5 pr-3 font-mono text-zinc-300">{c.source}</td>
                  <td className="max-w-56 truncate py-1.5 pr-3 font-mono text-zinc-300" title={c.dest}>
                    {c.dest}
                  </td>
                  <td className="hidden py-1.5 pr-3 text-zinc-500 sm:table-cell">{c.network}</td>
                  <td className="hidden py-1.5 pr-3 font-mono text-xs text-indigo-300 md:table-cell">{c.inboundTag || "-"}</td>
                  <td className="hidden py-1.5 pr-3 font-mono text-xs text-zinc-400 lg:table-cell">{c.chains.join(" → ") || "-"}</td>
                  <td className="py-1.5 pr-3 text-right font-mono text-emerald-400">{fmtRate(c.upBps)}</td>
                  <td className="py-1.5 pr-3 text-right font-mono text-sky-400">{fmtRate(c.downBps)}</td>
                  <td className="hidden py-1.5 pr-3 text-right font-mono text-zinc-500 md:table-cell">
                    {fmtBytes(c.upTotal)} / {fmtBytes(c.downTotal)}
                  </td>
                  <td className="hidden py-1.5 pr-3 text-right font-mono text-zinc-500 sm:table-cell">{fmtDuration(c.start, nowMs)}</td>
                  <td className="py-1.5 text-right">
                    <button
                      className="btn-ghost text-xs text-red-400 hover:text-red-300"
                      disabled={busyConn === c.id}
                      onClick={() => void kill(c)}
                      title="通过 Clash API 断开该连接"
                    >
                      {busyConn === c.id ? "…" : "断开"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card text-xs text-zinc-500">
        数据经面板 ↔ 服务器的 SSH 隧道读取 Clash API（仅 127.0.0.1 可达），约 1 秒刷新；
        「断开」按钮会记录审计日志。
      </div>
    </div>
  );
}
