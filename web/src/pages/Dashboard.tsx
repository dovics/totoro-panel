import { useCallback, useEffect, useState } from "react";
import { api, type AuditEntry, type ConfigDriftResponse, type DashboardLiveRow, type LocalEgressStatus, type LocalLiveStatus, type TrafficOverviewRow } from "../api";
import { fmtBytes, fmtRate } from "./LiveConnections";

type PlatformInfo = { version: string; node: string; bun: string | null; uptimeSec: number };

const TUNNEL_LABEL: Record<string, { cls: string; text: string }> = {
  connected: { cls: "badge-green", text: "监控中" },
  connecting: { cls: "badge-amber", text: "隧道连接中" },
  reconnecting: { cls: "badge-amber", text: "隧道重连中" },
  error: { cls: "badge-red", text: "隧道错误" },
};

/** Chain-target display for the local proxy card (mirrors the Egress page). */
function chainLabel(status: LocalEgressStatus): { text: string; cls: string } {
  if (!status.enabled) return { text: "未启用", cls: "text-zinc-500" };
  if (status.chain === null) return { text: "未配置（直连）", cls: "text-amber-400" };
  return status.chain.ok
    ? { text: `✓ ${status.chain.tag}`, cls: "text-emerald-400" }
    : { text: `✗ ${status.chain.reason}`, cls: "text-red-400" };
}

export default function DashboardPage() {
  const [servers, setServers] = useState<{ id: string; name: string; type: string }[]>([]);
  const [states, setStates] = useState<Record<string, { running: boolean; status: string | null }>>({});
  const [drift, setDrift] = useState<ConfigDriftResponse | null>(null);
  const [egressDegraded, setEgressDegraded] = useState<string | null>(null);
  const [live, setLive] = useState<DashboardLiveRow[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [traffic, setTraffic] = useState<TrafficOverviewRow[]>([]);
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
  const totalUp = live.reduce((acc, s) => acc + s.upBps, 0);
  const totalDown = live.reduce((acc, s) => acc + s.downBps, 0);
  const onlineDevices = live.reduce((acc, s) => acc + s.onlineDevices, 0);
  const activeConns = live.reduce((acc, s) => acc + s.activeConns, 0);
  const periodTraffic = traffic.reduce((acc, r) => acc + r.usedBytes, 0);
  const exceededUsers = traffic.filter((r) => r.exceeded).length;
  const disabledUsers = traffic.filter((r) => !r.enabled).length;

  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold">仪表盘</h1>
      {egressDegraded && (
        <div className="rounded-xl border border-amber-900/60 bg-amber-950/40 p-4 text-sm text-amber-300">
          ⚠ 本机代理已降级为 direct：{egressDegraded}。发往本机混合端口的代理流量正直接从面板主机出网，不经代理节点。请在{" "}
          <a href="#/egress" className="underline hover:text-amber-200">本机代理</a>{" "}页修复链路目标或重新应用配置。
        </div>
      )}
      {drifted.length > 0 && (
        <div className="rounded-xl border border-red-900/60 bg-red-950/40 p-4">
          <div className="text-sm font-medium text-red-300">
            ⚠ {drifted.length} 台服务器的配置可能滞后于最新凭证变更
          </div>
          <p className="mt-1 text-xs text-red-400/80">
            以下服务器上有用户的凭证在最近一次成功下发之后又被修改，正在运行的 sing-box 可能仍持有旧凭证，代理链路会认证失败。请进入服务器页重新下发配置。
          </p>
          <ul className="mt-2 space-y-1">
            {drifted.map((d) => (
              <li key={d.serverId} className="text-xs text-red-300">
                <a href={`#/servers/${d.serverId}`} className="hover:underline">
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
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="card">
          <div className="text-3xl font-semibold">{servers.length}</div>
          <div className="mt-1 text-xs text-zinc-500">服务器（{sshCount} 台 SSH）</div>
        </div>
        <div className="card">
          <div className="text-3xl font-semibold">
            {Object.values(states).filter((s) => s.running).length}
          </div>
          <div className="mt-1 text-xs text-zinc-500">运行中的 sing-box</div>
        </div>
        <div className="card">
          <div className="text-3xl font-semibold">{onlineDevices}</div>
          <div className="mt-1 text-xs text-zinc-500">在线设备（3 分钟内有连接）</div>
        </div>
        <div className="card">
          <div className="flex items-baseline gap-3">
            <span className="text-xl font-semibold text-emerald-400">↑ {fmtRate(totalUp)}</span>
            <span className="text-xl font-semibold text-sky-400">↓ {fmtRate(totalDown)}</span>
          </div>
          <div className="mt-1 text-xs text-zinc-500">实时速率 · {activeConns} 条活跃连接</div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <div className="card">
          <div className="text-3xl font-semibold">{fmtBytes(periodTraffic)}</div>
          <div className="mt-1 text-xs text-zinc-500">本期代理流量（配额周期内）</div>
        </div>
        <div className="card">
          <div className={`text-3xl font-semibold ${exceededUsers ? "text-red-400" : ""}`}>{exceededUsers}</div>
          <div className="mt-1 text-xs text-zinc-500">超限用户</div>
        </div>
        <div className="card">
          <div className={`text-3xl font-semibold ${disabledUsers ? "text-amber-400" : ""}`}>{disabledUsers}</div>
          <div className="mt-1 text-xs text-zinc-500">被禁用用户</div>
        </div>
      </div>

      <div className="card">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-medium text-zinc-300">服务器实时概览</h2>
          <a href="#/live-connections" className="text-xs text-indigo-400 hover:underline">
            实时连接 →
          </a>
        </div>
        {live.length === 0 ? (
          <div className="text-sm text-zinc-500">暂无服务器。</div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {live.map((s) => {
              const badge = s.tunnelStatus ? TUNNEL_LABEL[s.tunnelStatus] : null;
              const isDrifted = driftByServer.get(s.serverId)?.drifted;
              if (s.type !== "ssh") {
                // HYPE-104: dedicated 本机代理 status card (supervisor truth,
                // not tunnel state) with quick links to the egress page.
                return (
                  <div key={s.serverId} className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium">{s.name}</span>
                      {s.localRunning ? (
                        <span className="badge-green">运行中</span>
                      ) : s.localLastError ? (
                        <span className="badge-red" title={s.localLastError}>启动失败</span>
                      ) : (
                        <span className="badge-gray">已停止</span>
                      )}
                    </div>
                    <div className="mt-2 text-xs text-zinc-500">
                      {s.localRunning
                        ? `PID ${s.localPid ?? "-"} · 自 ${s.localStartedAt ? new Date(s.localStartedAt).toLocaleString("zh-CN", { hour12: false }) : "-"}`
                        : "本机 sing-box 未运行；可在本机代理页启动。"}
                    </div>
                    <div className="mt-1 flex items-baseline gap-3 font-mono text-sm">
                      <span className="text-emerald-400">↑ {fmtRate(s.upBps)}</span>
                      <span className="text-sky-400">↓ {fmtRate(s.downBps)}</span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-xs">
                      <span className="text-zinc-500">监听端口 {s.serverId === "local" ? "见本机代理页" : "-"}</span>
                      <a href="#/egress" className="text-indigo-400 hover:underline">本机代理 →</a>
                    </div>
                  </div>
                );
              }
              return (
                <div key={s.serverId} className={`rounded-xl border bg-zinc-900/60 p-3 ${isDrifted ? "border-red-800" : "border-zinc-800"}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium">{s.name}</span>
                    <span className="flex items-center gap-1">
                      {isDrifted && <span className="badge-red" title="凭证已变更但配置未重新下发">配置滞后</span>}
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
          <a href="#/egress" className="text-xs text-indigo-400 hover:underline">
            本机代理设置 →
          </a>
        </div>
        {(() => {
          const st = localLive?.status;
          const live = localLive?.live ?? null;
          if (!st) return <div className="text-sm text-zinc-500">加载中…</div>;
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
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <div>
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
                <div className="mt-0.5 text-xs text-zinc-600">本地 sing-box 进程</div>
              </div>
              <div>
                <div className="font-mono text-sm text-zinc-300">
                  {st.enabled ? `${st.listenHost}:${st.port}` : "—"}
                </div>
                <div className="mt-0.5 text-xs text-zinc-600">监听地址（HTTP + SOCKS）</div>
              </div>
              <div>
                <div className={`font-mono text-sm ${chainLabel(st).cls}`}>{chainLabel(st).text}</div>
                <div className="mt-0.5 text-xs text-zinc-600">链路目标</div>
              </div>
              <div>
                <div className="flex items-baseline gap-3 font-mono text-sm">
                  <span className="text-emerald-400">↑ {fmtRate(live?.upBps ?? 0)}</span>
                  <span className="text-sky-400">↓ {fmtRate(live?.downBps ?? 0)}</span>
                </div>
                <div className="mt-0.5 text-xs text-zinc-600">
                  {live ? `实时速率 · ${live.activeConns} 条活跃连接` : "实时速率 · 无数据（实例未运行或刚启动）"}
                </div>
              </div>
            </div>
          );
        })()}
        {localLive?.status.lastError && (
          <div className="mt-2 rounded-lg bg-red-950/40 p-2 text-xs text-red-400">
            {localLive.status.lastError}
          </div>
        )}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="card">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-medium text-zinc-300">最近动态</h2>
            <a href="#/settings/audit" className="text-xs text-indigo-400 hover:underline">全部审计 →</a>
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
        <div className="card">
          <h2 className="mb-2 text-sm font-medium text-zinc-300">面板信息</h2>
          <dl className="space-y-1 text-xs text-zinc-500">
            <div className="flex justify-between"><dt>版本</dt><dd className="font-mono text-zinc-300">{platform?.version ?? "-"}</dd></div>
            <div className="flex justify-between"><dt>运行时</dt><dd className="font-mono">{platform ? `${platform.node} · Bun ${platform.bun ?? "?"}` : "-"}</dd></div>
            <div className="flex justify-between"><dt>进程运行时长</dt><dd className="font-mono">{platform ? `${Math.floor(platform.uptimeSec / 60)} 分 ${platform.uptimeSec % 60} 秒` : "-"}</dd></div>
            <div className="flex justify-between"><dt>架构</dt><dd>内网面板 · SSH 远程运维</dd></div>
            <div className="flex justify-between"><dt>代理核心</dt><dd>sing-box</dd></div>
          </dl>
        </div>
      </div>
    </div>
  );
}
