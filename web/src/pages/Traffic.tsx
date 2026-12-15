import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type TrafficOverviewRow, type DailyPoint, type UserTrafficBundle, type QuotaEventRow } from "../api";
import { fmtBytes, fmtRate } from "./LiveConnections";

/**
 * Traffic statistics & quota management (stage 6, HYPE-87).
 *
 * - Overview cards: totals for the last 7/30 days
 * - Per-user table: quota period usage, progress bars, exceeded/expired
 *   badges, unblock action
 * - Daily stacked bar chart (up/down) for the whole system or one user
 * - User drawer: 30-day curve, device list, quota event history
 *
 * Charts are dependency-free SVG (stacked bars + line/area) — no ECharts
 * bundle for the two chart types the panel actually needs.
 */

const users_reset_label: Record<string, string> = {
  none: "不限周期",
  daily: "每日重置",
  monthly: "每月重置",
};

function dayLabel(day: string): string {
  return day.slice(5); // MM-DD
}

function fillDays(series: DailyPoint[], days: number): DailyPoint[] {
  const map = new Map(series.map((p) => [p.day, p]));
  const out: DailyPoint[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    out.push(map.get(d) ?? { day: d, upBytes: 0, downBytes: 0 });
  }
  return out;
}

/** Stacked bar chart: up (emerald) over down (sky), SVG, zero deps. */
function DailyChart({ series, height = 180 }: { series: DailyPoint[]; height?: number }) {
  const max = Math.max(1, ...series.map((p) => p.upBytes + p.downBytes));
  const barW = 100 / Math.max(series.length, 1);
  return (
    <div>
      <svg viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" className="w-full" style={{ height }}>
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={f} x1={0} x2={100} y1={height * f} y2={height * f} stroke="#27272a" strokeWidth={0.5} />
        ))}
        {series.map((p, i) => {
          const total = p.upBytes + p.downBytes;
          const hTotal = (total / max) * (height - 4);
          const hDown = (p.downBytes / max) * (height - 4);
          const hUp = hTotal - hDown;
          const x = i * barW + barW * 0.15;
          const w = barW * 0.7;
          return (
            <g key={p.day}>
              {hDown > 0 && (
                <rect x={x} y={height - hDown} width={w} height={hDown} fill="#38bdf8" opacity={0.85}>
                  <title>{`${p.day} 下载 ${fmtBytes(p.downBytes)}`}</title>
                </rect>
              )}
              {hUp > 0 && (
                <rect x={x} y={height - hTotal} width={w} height={hUp} fill="#34d399" opacity={0.85}>
                  <title>{`${p.day} 上传 ${fmtBytes(p.upBytes)}`}</title>
                </rect>
              )}
              {total === 0 && <rect x={x} y={height - 2} width={w} height={2} fill="#3f3f46" />}
            </g>
          );
        })}
      </svg>
      <div className="mt-1 flex justify-between text-[10px] text-zinc-500">
        {series
          .filter((_, i) => series.length <= 10 || i % Math.ceil(series.length / 10) === 0)
          .map((p) => (
            <span key={p.day}>{dayLabel(p.day)}</span>
          ))}
      </div>
      <div className="mt-1 flex items-center gap-4 text-xs text-zinc-400">
        <span className="flex items-center gap-1"><span className="inline-block size-2 rounded-sm bg-emerald-400" /> 上传</span>
        <span className="flex items-center gap-1"><span className="inline-block size-2 rounded-sm bg-sky-400" /> 下载</span>
        <span className="ml-auto text-zinc-500">峰值 {fmtBytes(max)}</span>
      </div>
    </div>
  );
}

function QuotaBar({ row }: { row: TrafficOverviewRow }) {
  if (row.quotaBytes <= 0) {
    return <span className="text-xs text-zinc-500">不限</span>;
  }
  const pct = Math.min(100, (row.usedBytes / row.quotaBytes) * 100);
  const cls = row.exceeded ? "bg-red-500" : pct > 80 ? "bg-amber-500" : "bg-indigo-500";
  return (
    <div className="min-w-32">
      <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-800">
        <div className={`h-full rounded-full ${cls}`} style={{ width: `${pct}%` }} />
      </div>
      <div className="mt-0.5 text-[10px] text-zinc-500">
        {fmtBytes(row.usedBytes)} / {fmtBytes(row.quotaBytes)}（{pct.toFixed(0)}%）
      </div>
    </div>
  );
}

function UserDrawer({ userId, onClose, onChanged }: { userId: string; onClose: () => void; onChanged: () => void }) {
  const [bundle, setBundle] = useState<UserTrafficBundle | null>(null);
  const [events, setEvents] = useState<QuotaEventRow[]>([]);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const [b, h] = await Promise.all([api.userTraffic(userId), api.quotaHistory(userId)]);
      setBundle(b);
      setEvents(h.events);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [userId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const unblock = async () => {
    if (!confirm("确认解除该用户的配额/到期禁用？配额周期将重新计算。")) return;
    try {
      await api.unblockUser(userId);
      refresh();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50" onClick={onClose}>
      <div
        className="h-full w-full max-w-xl overflow-y-auto border-l border-zinc-800 bg-zinc-950 p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-lg font-semibold">
            用户流量：{bundle?.user.username ?? "…"}
          </h3>
          <button className="btn-ghost" onClick={onClose}>关闭</button>
        </div>
        {error && <div className="card mb-3 text-sm text-red-400">{error}</div>}
        {!bundle ? (
          <div className="text-zinc-500">加载中…</div>
        ) : (
          <div className="space-y-4">
            <div className="card">
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <span className={bundle.user.enabled ? "badge-green" : "badge-red"}>
                  {bundle.user.enabled ? "启用" : "已禁用"}
                </span>
                <span className="text-zinc-400">
                  本期已用 <b className="text-zinc-100">{bundle.usageLabel}</b>
                  {bundle.quotaLabel ? ` / ${bundle.quotaLabel}` : "（不限）"}
                </span>
                <span className="text-xs text-zinc-500">
                  ↑ {fmtBytes(bundle.usage.upBytes)}　↓ {fmtBytes(bundle.usage.downBytes)}
                </span>
                {bundle.usage.exceeded && <span className="badge-red">配额已超</span>}
                <span className="text-xs text-zinc-500">{users_reset_label[bundle.user.quotaReset] ?? bundle.user.quotaReset}</span>
                <div className="ml-auto">
                  {!bundle.user.enabled && (
                    <button className="btn-primary" onClick={unblock}>解除禁用</button>
                  )}
                </div>
              </div>
            </div>

            <div className="card">
              <div className="mb-2 text-sm font-medium text-zinc-300">近 30 天流量</div>
              {bundle.daily.length === 0 ? (
                <div className="py-8 text-center text-sm text-zinc-500">暂无采样数据（需要服务器端 sing-box 支持 v2ray_api 且有流量产生）</div>
              ) : (
                <DailyChart series={fillDays(bundle.daily, 30)} />
              )}
            </div>

            <div className="card">
              <div className="mb-2 text-sm font-medium text-zinc-300">设备（按服务器最近观察）</div>
              {bundle.devices.length === 0 ? (
                <div className="text-sm text-zinc-500">暂无设备记录</div>
              ) : (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-zinc-500">
                      <th className="py-1">IP</th>
                      <th className="py-1">别名</th>
                      <th className="py-1">最近在线</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bundle.devices.slice(0, 10).map((d) => (
                      <tr key={d.id} className="border-t border-zinc-800/60">
                        <td className="py-1.5 font-mono text-xs">{d.ip}</td>
                        <td className="py-1.5">{d.alias ?? "—"}</td>
                        <td className="py-1.5 text-xs text-zinc-500">{d.lastSeenAt.replace("T", " ").slice(0, 16)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            <div className="card">
              <div className="mb-2 text-sm font-medium text-zinc-300">配额事件</div>
              {events.length === 0 ? (
                <div className="text-sm text-zinc-500">无（未被自动禁用过）</div>
              ) : (
                <ul className="space-y-2 text-sm">
                  {events.slice(0, 10).map((ev) => (
                    <li key={ev.id} className="flex items-start gap-2">
                      <span className={ev.event === "disabled" ? "badge-red" : "badge-green"}>
                        {ev.event === "disabled" ? "禁用" : "恢复"}
                      </span>
                      <span className="min-w-0 flex-1 text-zinc-300">{ev.reason ?? "—"}</span>
                      <span className="shrink-0 text-xs text-zinc-500">{ev.createdAt.replace("T", " ").slice(0, 16)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default function TrafficPage({
  serverId = null,
  embedded = false,
}: {
  /** HYPE-110: optional instance filter; null = all instances. */
  serverId?: string | null;
  /** Hide the page header when embedded in 运营监控. */
  embedded?: boolean;
} = {}) {
  const [rows, setRows] = useState<TrafficOverviewRow[]>([]);
  const [summary, setSummary] = useState<DailyPoint[]>([]);
  const [days, setDays] = useState(7);
  const [focusUser, setFocusUser] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [enforcing, setEnforcing] = useState(false);
  const [enforceMsg, setEnforceMsg] = useState("");

  const refresh = useCallback(async () => {
    try {
      const [ov, sum] = await Promise.all([
        api.trafficOverview(serverId ?? undefined),
        api.trafficSummary(30, serverId ?? undefined),
      ]);
      setRows(ov.users);
      setSummary(sum.series);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [serverId]);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 30_000);
    return () => clearInterval(t);
  }, [refresh]);

  const chartSeries = useMemo(() => fillDays(summary, days), [summary, days]);

  const totals = useMemo(() => {
    let up = 0, down = 0;
    for (const p of chartSeries) {
      up += p.upBytes;
      down += p.downBytes;
    }
    return { up, down, total: up + down };
  }, [chartSeries]);

  const periodTotals = useMemo(() => {
    let up = 0, down = 0;
    for (const r of rows) {
      up += r.upBytes;
      down += r.downBytes;
    }
    return { up, down, total: up + down };
  }, [rows]);

  const enforce = async () => {
    setEnforcing(true);
    setEnforceMsg("");
    try {
      const r = await api.quotaEnforce();
      setEnforceMsg(`检查 ${r.checked} 个用户，禁用 ${r.disabled.length}${r.errors.length ? `，错误 ${r.errors.length}` : ""}`);
      refresh();
    } catch (e) {
      setEnforceMsg((e as Error).message);
    } finally {
      setEnforcing(false);
    }
  };

  const unblockRow = async (row: TrafficOverviewRow) => {
    if (!confirm(`确认解除 ${row.username} 的禁用？配额周期将重新计算。`)) return;
    try {
      await api.unblockUser(row.id);
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="space-y-4">
      {!embedded && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">流量统计</h2>
          <div className="flex items-center gap-2">
            <select className="input w-auto" value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value={7}>近 7 天</option>
              <option value={30}>近 30 天</option>
              <option value={90}>近 90 天</option>
            </select>
            <button className="btn-ghost" onClick={enforce} disabled={enforcing}>
              {enforcing ? "检查中…" : "立即检查配额"}
            </button>
          </div>
        </div>
      )}
      {embedded && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <select className="input w-auto" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={7}>近 7 天</option>
            <option value={30}>近 30 天</option>
            <option value={90}>近 90 天</option>
          </select>
          <button className="btn-ghost" onClick={enforce} disabled={enforcing}>
            {enforcing ? "检查中…" : "立即检查配额"}
          </button>
        </div>
      )}

      {error && <div className="card text-sm text-red-400">{error}</div>}
      {enforceMsg && <div className="card text-sm text-zinc-400">{enforceMsg}</div>}

      {/* summary cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="card">
          <div className="text-xs text-zinc-500">本期总用量（所有用户）</div>
          <div className="mt-1 text-2xl font-semibold text-zinc-100">{fmtBytes(periodTotals.total)}</div>
          <div className="mt-0.5 text-xs text-zinc-500">
            ↑ {fmtBytes(periodTotals.up)} · ↓ {fmtBytes(periodTotals.down)}
          </div>
        </div>
        <div className="card">
          <div className="text-xs text-zinc-500">近 {days} 天总流量</div>
          <div className="mt-1 text-2xl font-semibold text-zinc-100">{fmtBytes(totals.total)}</div>
          <div className="mt-0.5 text-xs text-zinc-500">
            ↑ {fmtBytes(totals.up)} · ↓ {fmtBytes(totals.down)}
          </div>
        </div>
        <div className="card">
          <div className="text-xs text-zinc-500">超限用户</div>
          <div className={`mt-1 text-2xl font-semibold ${rows.some((r) => r.exceeded) ? "text-red-400" : "text-zinc-100"}`}>
            {rows.filter((r) => r.exceeded).length}
          </div>
        </div>
        <div className="card">
          <div className="text-xs text-zinc-500">已禁用 / 到期</div>
          <div className="mt-1 text-2xl font-semibold text-zinc-100">
            {rows.filter((r) => !r.enabled).length} / {rows.filter((r) => r.expired).length}
          </div>
        </div>
      </div>

      {/* daily chart */}
      <div className="card">
        <div className="mb-2 text-sm font-medium text-zinc-300">每日流量（全部用户）</div>
        {chartSeries.every((p) => p.upBytes + p.downBytes === 0) ? (
          <div className="py-10 text-center text-sm text-zinc-500">
            暂无数据：流量采样每 30 秒运行一次，产生代理流量后这里会出现曲线
          </div>
        ) : (
          <DailyChart series={chartSeries} />
        )}
      </div>

      {/* per-user table */}
      <div className="card overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead>
            <tr className="text-left text-xs text-zinc-500">
              <th className="py-2 pr-3">用户</th>
              <th className="py-2 pr-3">状态</th>
              <th className="py-2 pr-3">本期用量 / 配额</th>
              <th className="py-2 pr-3">↑ / ↓</th>
              <th className="py-2 pr-3">近 30 天</th>
              <th className="py-2 pr-3">周期</th>
              <th className="py-2"></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr><td colSpan={7} className="py-6 text-center text-zinc-500">暂无用户</td></tr>
            )}
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-zinc-800/60">
                <td className="py-2 pr-3 font-medium text-zinc-100">{r.username}</td>
                <td className="py-2 pr-3">
                  {r.enabled ? (
                    r.expired ? <span className="badge-red">已到期</span> : <span className="badge-green">正常</span>
                  ) : (
                    <span className="badge-gray">已禁用</span>
                  )}
                  {r.exceeded && <span className="badge-red ml-1">超限</span>}
                </td>
                <td className="py-2 pr-3"><QuotaBar row={r} /></td>
                <td className="py-2 pr-3 font-mono text-xs">
                  <span className="text-emerald-400">↑{fmtBytes(r.upBytes)}</span>{" "}
                  <span className="text-sky-400">↓{fmtBytes(r.downBytes)}</span>
                </td>
                <td className="py-2 pr-3">{fmtBytes(r.recentBytes)}</td>
                <td className="py-2 pr-3 text-xs text-zinc-500">{users_reset_label[r.quotaReset] ?? r.quotaReset}</td>
                <td className="py-2 text-right">
                  <div className="flex justify-end gap-1.5">
                    <button className="btn-ghost" onClick={() => setFocusUser(r.id)}>流量详情</button>
                    {!r.enabled && (
                      <button className="btn-primary" onClick={() => unblockRow(r)}>解除禁用</button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="text-xs text-zinc-600">
        采样机制：面板每 30 秒通过 SSH 隧道读取服务器 sing-box 的 v2ray_api 计数器（读后清零），按用户/小时落库；配额超限或账号到期会自动禁用并重新下发配置。服务器需安装带 with_v2ray_api 标签的 sing-box 构建。
      </div>

      {focusUser && (
        <UserDrawer userId={focusUser} onClose={() => setFocusUser(null)} onChanged={refresh} />
      )}
    </div>
  );
}

// re-export for the dashboard to reuse
export { fmtRate };
