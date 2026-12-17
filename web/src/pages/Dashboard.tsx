import { useCallback, useEffect, useState } from "react";
import { api, type AuditEntry, type ConfigDriftResponse, type DashboardLiveRow, type LocalEgressStatus, type LocalLiveStatus, type TrafficOverviewRow } from "../api";
import { fmtBytes, fmtRate } from "../lib/format";
import { LineChart, useRateHistory } from "../components/charts";
import { fmtAxisRate } from "../components/charts/types";
import { IconCheck, IconCross, IconWarn } from "../components/icons";
import { Skeleton } from "../components/ui";

type PlatformInfo = { version: string; node: string; bun: string | null; uptimeSec: number };

const TUNNEL_LABEL: Record<string, { cls: string; text: string }> = {
  connected: { cls: "badge-green", text: "监控中" },
  connecting: { cls: "badge-amber", text: "隧道连接中" },
  reconnecting: { cls: "badge-amber", text: "隧道重连中" },
  error: { cls: "badge-red", text: "隧道错误" },
};

/** Chain-target display for the local proxy card (mirrors the Egress page). */
function chainLabel(status: LocalEgressStatus): { text: string; cls: string; icon: "ok" | "err" | null } {
  if (!status.enabled) return { text: "未启用", cls: "text-zinc-500", icon: null };
  if (status.chain === null) return { text: "未配置（直连）", cls: "text-amber-400", icon: null };
  return status.chain.ok
    ? { text: status.chain.tag ?? "", cls: "text-emerald-400", icon: "ok" as const }
    : { text: status.chain.reason ?? "", cls: "text-red-400", icon: "err" as const };
}

/** Fill missing days with zero rows so the trend chart spans exactly 30 days. */
function fillDays(series: { day: string; upBytes: number; downBytes: number }[], days: number) {
  const map = new Map(series.map((p) => [p.day, p]));
  const out: { day: string; upBytes: number; downBytes: number }[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    out.push(map.get(d) ?? { day: d, upBytes: 0, downBytes: 0 });
  }
  return out;
}

/** KPI card: big number + muted caption. */
function KpiCard({ value, label, cls }: { value: React.ReactNode; label: string; cls?: string }) {
  return (
    <div className="card">
      <div className={`text-2xl font-semibold lg:text-3xl ${cls ?? ""}`}>{value}</div>
      <div className="mt-1 text-xs text-zinc-500">{label}</div>
    </div>
  );
}

export default function DashboardPage() {
  const [servers, setServers] = useState<{ id: string; name: string; type: string }[]>([]);
  const [states, setStates] = useState<Record<string, { running: boolean; status: string | null }>>({});
  const [drift, setDrift] = useState<ConfigDriftResponse | null>(null);
  const [egressDegraded, setEgressDegraded] = useState<string | null>(null);
  const [live, setLive] = useState<DashboardLiveRow[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [traffic, setTraffic] = useState<TrafficOverviewRow[]>([]);
  const [summary, setSummary] = useState<{ day: string; upBytes: number; downBytes: number }[]>([]);
  const [platform, setPlatform] = useState<PlatformInfo | null>(null);
  const [localLive, setLocalLive] = useState<LocalLiveStatus | null>(null);

  const refreshLive = useCallback(async () => {
    try {
      const r = await api.dashboardLive();
      setLive(r.servers);
    } catch {
      /* best-effort */
    }
  }, []);

  const refreshLocal = useCallback(async () => {
    try {
      setLocalLive(await api.localLive());
    } catch {
      /* best-effort */
    }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const list = await api.servers();
        setServers(list);
        const next: Record<string, { running: boolean; status: string | null }> = {};
        for (const s of list) {
          try {
            const st = await api.configState(s.id);
            next[s.id] = { running: st.runtime?.running ?? false, status: st.status };
          } catch {
            next[s.id] = { running: false, status: null };
          }
        }
        setStates(next);
      } catch {
        /* dashboard is best-effort */
      }
      try {
        setAudit((await api.audit(8)) ?? []);
      } catch {
        /* ignore */
      }
      try {
        setDrift(await api.configDrift());
      } catch {
        /* best-effort */
      }
      try {
        // HYPE-99: egress degraded to direct must be visible on the landing
        // page — scripts pointing at the mixed port keep working (TCP-wise)
        // but exit directly, which is invisible from the proxy user's view.
        const st = await api.egressStatus();
        setEgressDegraded(st.enabled && st.degraded ? st.degraded : null);
      } catch {
        /* best-effort */
      }
      try {
        setTraffic((await api.trafficOverview()).users ?? []);
      } catch {
        /* stats is best-effort */
      }
      try {
        // HYPE-114: same source the Traffic page already polls — reuse it for
        // the trend chart instead of inventing a new aggregation.
        setSummary((await api.trafficSummary(30)).series ?? []);
      } catch {
        /* stats is best-effort */
      }
      try {
        const res = await fetch("/api/platform-info");
        if (res.ok) setPlatform(await res.json());
      } catch {
        /* ignore */
      }
    })();
  }, []);

  // live rates / devices refresh every 3s (local proxy card rides the same cadence)
  useEffect(() => {
    void refreshLive();
    void refreshLocal();
    const t = setInterval(() => {
      void refreshLive();
      void refreshLocal();
    }, 3000);
    return () => clearInterval(t);
  }, [refreshLive, refreshLocal]);

  const sshCount = servers.filter((s) => s.type === "ssh").length;
  const drifted = drift?.drifted ?? [];
  const driftByServer = new Map((drift?.servers ?? []).map((d) => [d.serverId, d]));
  // HYPE-107: the overview lists SSH servers only — the panel-managed local
  // sing-box has its dedicated 本机代理 status card below, and the backend
  // already filters type='local' out of /api/dashboard-live. This frontend
  // filter only guards older panel deployments whose API still returns the
  // local row.
  const sshLive = live.filter((s) => s.type === "ssh");
  // Totals deliberately keep the full server set (SSH rows from the API plus
  // the local proxy's own live data) so the summary cards still count the
  // local proxy's rates and devices instead of silently dropping them.
  const localUp = localLive?.live?.upBps ?? 0;
  const localDown = localLive?.live?.downBps ?? 0;
  const totalUp = sshLive.reduce((acc, s) => acc + s.upBps, 0) + localUp;
  const totalDown = sshLive.reduce((acc, s) => acc + s.downBps, 0) + localDown;
  const onlineDevices =
    sshLive.reduce((acc, s) => acc + s.onlineDevices, 0) + (localLive?.live?.onlineDevices ?? 0);
  const activeConns =
    sshLive.reduce((acc, s) => acc + s.activeConns, 0) + (localLive?.live?.activeConns ?? 0);
  const periodTraffic = traffic.reduce((acc, r) => acc + r.usedBytes, 0);
  const exceededUsers = traffic.filter((r) => r.exceeded).length;
  const disabledUsers = traffic.filter((r) => !r.enabled).length;

  // HYPE-114 M2-2: 5-minute rolling window of the 3s-poll totals, same
  // scope as the KPI row (SSH instances + the local proxy).
  const rateHist = useRateHistory(totalUp, totalDown);

  // HYPE-114 M2-3: 30-day up/down trend from the already-polled summary.
  const trendSeries = fillDays(summary, 30);
  const trendUp = trendSeries.reduce((a, p) => a + p.upBytes, 0);
  const trendDown = trendSeries.reduce((a, p) => a + p.downBytes, 0);

  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold">仪表盘</h1>
      {egressDegraded && (
        <div className="rounded-xl border border-amber-900/60 bg-amber-950/40 p-4 text-sm text-amber-300">
          <IconWarn className="mr-1.5 inline h-3.5 w-3.5" />本机代理已降级为 direct：{egressDegraded}。发往本机混合端口的代理流量正直接从面板主机出网，不经代理节点。请在{" "}
          <a href="#/egress" className="underline hover:text-amber-200">本机代理</a>{" "}页修复链路目标或重新应用配置。
        </div>
      )}
      {drifted.length > 0 && (
        <div className="rounded-xl border border-red-900/60 bg-red-950/40 p-4">
          <div className="text-sm font-medium text-red-300">
            <IconWarn className="mr-1.5 inline h-3.5 w-3.5" />
            {drifted.length} 台服务器的配置可能滞后于最新凭证变更
          </div>
          <p className="mt-1 text-xs text-red-400/80">
            以下服务器上有用户的凭证在最近一次成功下发之后又被修改，正在运行的 sing-box 可能仍持有旧凭证，代理链路会认证失败。请进入服务器页重新下发配置。
          </p>
          <ul className="mt-2 space-y-1">
            {drifted.map((d) => (
              <li key={d.serverId} className="text-xs text-red-300">
                {/* HYPE-109: alarm entry clicks through to where the sync
                    happens — the server detail page (本机代理 for the local
                    instance, which has no detail route). */}
                <a
                  href={d.serverId === "local" || d.serverType === "local" ? "#/egress" : `#/servers/${d.serverId}`}
                  className="font-medium hover:underline"
                >
                  {d.serverName}
                </a>{" "}
                <span className="text-red-400/70">
                  — 受影响节点：{d.affectedTags.join(", ")}；凭证变更时间{" "}
                  {d.lastCredentialChange ? new Date(d.lastCredentialChange).toLocaleString("zh-CN", { hour12: false }) : "-"}
                  {d.lastAppliedAt ? "，最后成功下发 " : "，从未成功下发"}
                  {d.lastAppliedAt ? new Date(d.lastAppliedAt).toLocaleString("zh-CN", { hour12: false }) : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* HYPE-114 M2-3: the former two card rows merged into one KPI row */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-7">
        <KpiCard value={sshCount} label="SSH 服务器" />
        <KpiCard value={Object.values(states).filter((s) => s.running).length} label="运行中的 sing-box" />
        <KpiCard value={onlineDevices} label="在线设备（3 分钟内有连接）" />
        <KpiCard
          value={
            <span className="flex items-baseline gap-2 font-mono text-lg lg:text-xl">
              <span className="text-emerald-400">↑ {fmtRate(totalUp)}</span>
              <span className="text-sky-400">↓ {fmtRate(totalDown)}</span>
            </span>
          }
          label={`实时速率 · ${activeConns} 条活跃连接`}
        />
        <KpiCard value={fmtBytes(periodTraffic)} label="本期代理流量（配额周期内）" />
        <KpiCard value={exceededUsers} label="超限用户" cls={exceededUsers ? "text-red-400" : ""} />
        <KpiCard value={disabledUsers} label="被禁用用户" cls={disabledUsers ? "text-amber-400" : ""} />
      </div>

      {/* HYPE-114 M2-2: realtime rate curve — 3s poll → 5-minute window */}
      <div className="card">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-medium text-zinc-300">实时速率</h2>
          <span className="text-[10px] text-zinc-600">近 5 分钟 · 每 3 秒采样（SSH 实例 + 本机代理）</span>
        </div>
        <LineChart
          height={200}
          series={[
            { key: "up", label: "↑ 上行", color: "var(--chart-up)", points: rateHist.up },
            { key: "down", label: "↓ 下行", color: "var(--chart-down)", points: rateHist.down },
          ]}
          emptyText={rateHist.fresh ? "正在采集实时速率…" : "暂无数据"}
          formatValue={fmtAxisRate}
        />
      </div>

      {/* HYPE-114 M2-3: 30-day traffic trend */}
      <div className="card">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-medium text-zinc-300">近 30 天流量趋势</h2>
          <a href="#/traffic" className="inline-flex min-h-10 items-center text-xs text-indigo-400 hover:underline">流量统计 →</a>
        </div>
        <div className="mb-2 flex items-baseline gap-4 text-xs text-zinc-500">
          <span>合计 <b className="text-zinc-100">{fmtBytes(trendUp + trendDown)}</b></span>
          <span className="text-emerald-400">↑ {fmtBytes(trendUp)}</span>
          <span className="text-sky-400">↓ {fmtBytes(trendDown)}</span>
        </div>
        <LineChart
          height={200}
          series={[
            {
              key: "up",
              label: "↑ 上行",
              color: "var(--chart-up)",
              points: trendSeries.map((p) => ({ t: new Date(`${p.day}T00:00:00`).getTime(), v: p.upBytes })),
            },
            {
              key: "down",
              label: "↓ 下行",
              color: "var(--chart-down)",
              points: trendSeries.map((p) => ({ t: new Date(`${p.day}T00:00:00`).getTime(), v: p.downBytes })),
            },
          ]}
          emptyText="暂无采样数据：产生代理流量后这里会出现 30 天趋势曲线"
          formatValue={fmtBytes}
          formatX={(t) => new Date(t).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })}
        />
      </div>

      {/* HYPE-114 M2-3: server overview beside the local proxy card */}
      <div className="grid gap-4 xl:grid-cols-3">
        <div className="card xl:col-span-2">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-medium text-zinc-300">服务器实时概览</h2>
            <a href="#/monitor/live" className="inline-flex min-h-10 items-center text-xs text-indigo-400 hover:underline">
              实时连接 →
            </a>
          </div>
          {sshLive.length === 0 ? (
            <div className="text-sm text-zinc-500">暂无服务器。</div>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {sshLive.map((s) => {
                const badge = s.tunnelStatus ? TUNNEL_LABEL[s.tunnelStatus] : null;
                const isDrifted = driftByServer.get(s.serverId)?.drifted;
                return (
                  <div key={s.serverId} className={`rounded-xl border bg-zinc-900/60 p-3 ${isDrifted ? "border-red-800" : "border-zinc-800"}`}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium">{s.name}</span>
                      <span className="flex items-center gap-1">
                        {isDrifted && (
                          /* HYPE-109: the drift marker itself jumps to the detail page. */
                          <a href={`#/servers/${s.serverId}`} className="badge-red px-1.5 py-1 hover:underline" title="凭证已变更但配置未重新下发，点击进入服务器详情处理">
                            配置滞后
                          </a>
                        )}
                        {badge ? (
                          <span className={badge.cls}>{badge.text}</span>
                        ) : (
                          <span className="badge-gray">未监控</span>
                        )}
                      </span>
                    </div>
                    <div className="mt-2 flex items-baseline gap-3 font-mono text-sm">
                      <span className="text-emerald-400">↑ {fmtRate(s.upBps)}</span>
                      <span className="text-sky-400">↓ {fmtRate(s.downBps)}</span>
                    </div>
                    <div className="mt-1 text-xs text-zinc-500">
                      活跃连接 {s.activeConns} · 在线设备 {s.onlineDevices}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="card">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-medium text-zinc-300">本机代理</h2>
            <a href="#/egress" className="inline-flex min-h-10 items-center text-xs text-indigo-400 hover:underline">
              本机代理设置 →
            </a>
          </div>
          {(() => {
            const st = localLive?.status;
            const live = localLive?.live ?? null;
            if (!st)
              return (
                <div className="space-y-2">
                  {/* HYPE-116 M4-2: skeleton instead of the bare 加载中… line */}
                  <Skeleton className="h-4 w-2/3" />
                  <Skeleton className="h-4 w-1/2" />
                </div>
              );
            if (!st.enabled && !st.running) {
              return (
                <div className="text-sm text-zinc-500">
                  本机代理未启用。可在{" "}
                  <a href="#/egress" className="text-indigo-400 hover:underline">本机代理</a>
                  {" "}页面开启混合入站。
                </div>
              );
            }
            return (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <span
                    className={`inline-block h-2 w-2 rounded-full ${st.running ? "bg-emerald-400" : "bg-zinc-600"}`}
                  />
                  <span className={`font-medium ${st.running ? "text-emerald-400" : "text-red-400"}`}>
                    {st.running ? "运行中" : "已停止"}
                  </span>
                  {st.running && st.pid != null && (
                    <span className="text-xs text-zinc-600">PID {st.pid}</span>
                  )}
                </div>
                <div className="space-y-2 text-sm">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-xs text-zinc-500">监听（HTTP + SOCKS）</span>
                    <span className="font-mono text-zinc-300">{st.enabled ? `${st.listenHost}:${st.port}` : "—"}</span>
                  </div>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-xs text-zinc-500">链路目标</span>
                    <span className={`inline-flex items-center gap-1 font-mono ${chainLabel(st).cls}`}>
                      {chainLabel(st).icon === "ok" && <IconCheck className="h-3 w-3" />}
                      {chainLabel(st).icon === "err" && <IconCross className="h-3 w-3" />}
                      {chainLabel(st).text}
                    </span>
                  </div>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-xs text-zinc-500">实时速率</span>
                    <span className="flex items-baseline gap-2 font-mono text-sm">
                      <span className="text-emerald-400">↑ {fmtRate(live?.upBps ?? 0)}</span>
                      <span className="text-sky-400">↓ {fmtRate(live?.downBps ?? 0)}</span>
                    </span>
                  </div>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-xs text-zinc-500">活跃连接</span>
                    <span className="font-mono text-zinc-300">{live ? live.activeConns : "—"}</span>
                  </div>
                </div>
                {live ? null : (
                  <div className="text-[10px] text-zinc-600">无 live 数据（实例未运行或刚启动）</div>
                )}
              </div>
            );
          })()}
          {localLive?.status.lastError && (
            <div className="mt-2 rounded-lg bg-red-950/40 p-2 text-xs text-red-400">
              {localLive.status.lastError}
            </div>
          )}
        </div>
      </div>

      {/* HYPE-114 M2-3: audit log full-width */}
      <div className="card">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-sm font-medium text-zinc-300">最近动态</h2>
          <a href="#/settings/audit" className="inline-flex min-h-10 items-center text-xs text-indigo-400 hover:underline">全部审计 →</a>
        </div>
        {audit.length === 0 ? (
          <div className="text-sm text-zinc-500">暂无记录。</div>
        ) : (
          <ul className="space-y-2">
            {audit.map((a) => (
              <li key={a.id} className="flex items-baseline justify-between gap-3 text-xs">
                <span className="truncate">
                  <span className="font-mono text-zinc-400">{a.action}</span>
                  {a.panelUsername ? <span className="text-zinc-600"> · {a.panelUsername}</span> : null}
                </span>
                <span className="shrink-0 text-zinc-600">
                  {new Date(a.createdAt).toLocaleString("zh-CN", { hour12: false })}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* HYPE-114 M2-3: panel info demoted from a headline card to a footer strip */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 px-1 text-xs text-zinc-600">
        <span>面板 v{platform?.version ?? "-"}</span>
        <span>运行时 {platform ? `${platform.node} · Bun ${platform.bun ?? "?"}` : "-"}</span>
        <span>运行时长 {platform ? `${Math.floor(platform.uptimeSec / 60)} 分 ${platform.uptimeSec % 60} 秒` : "-"}</span>
        <span>内网面板 · SSH 远程运维</span>
        <span>代理核心 sing-box</span>
      </div>
    </div>
  );
}
