import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type Inbound, type LocalEgressSettings, type LocalEgressStatus, type Server } from "../api";
import LocalProxyInsights from "./LocalProxyInsights";
import { IconCheck, IconCross, IconWarn } from "../components/icons";
import { Skeleton } from "../components/ui";

type Msg = { kind: "ok" | "err" | "warn"; text: string } | null;

/**
 * 本机代理 (HYPE-96): manage the panel machine's own mixed (HTTP+SOCKS)
 * ingress on the local sing-box instance, chained to a remote node.
 */
export default function EgressPage() {
  const [cfg, setCfg] = useState<LocalEgressSettings | null>(null);
  const [status, setStatus] = useState<LocalEgressStatus | null>(null);
  const [servers, setServers] = useState<Server[]>([]);
  const [inbounds, setInbounds] = useState<Record<string, Inbound[]>>({});
  const [enabled, setEnabled] = useState(false);
  const [listenHost, setListenHost] = useState("127.0.0.1");
  const [port, setPort] = useState("2080");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [chainServerId, setChainServerId] = useState("");
  const [chainInboundId, setChainInboundId] = useState("");
  const [autoStart, setAutoStart] = useState(true);
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [cfgRes, statusRes] = await Promise.all([api.egressGet(), api.egressStatus()]);
      setCfg(cfgRes);
      setStatus(statusRes);
      setEnabled(cfgRes.enabled);
      setListenHost(cfgRes.listenHost);
      setPort(String(cfgRes.port));
      setUsername(cfgRes.auth.username);
      setPassword(""); // never round-trip the password
      setChainServerId(cfgRes.chainServerId ?? "");
      setChainInboundId(cfgRes.chainInboundId ?? "");
      setAutoStart(cfgRes.autoStart !== false);
      if (statusRes.degraded) {
        setMsg({ kind: "warn", text: `出口已降级为 direct：${statusRes.degraded}。发往混合端口的流量将直接从本机出网。` });
      }
    } catch (err) {
      setMsg({ kind: "err", text: (err as Error).message });
    }
  }, []);

  useEffect(() => {
    load();
    api
      .servers()
      .then((list) => {
        setServers(list);
        // preload inbounds per server for the chain selector
        Promise.all(
          list.map((s) =>
            api
              .inbounds(s.id)
              .then((inbs) => [s.id, inbs] as const)
              .catch(() => [s.id, [] as Inbound[]] as const),
          ),
        ).then((entries) => setInbounds(Object.fromEntries(entries)));
      })
      .catch(() => setServers([]));
  }, [load]);

  const chainCandidates = useMemo(() => {
    const rows: { serverId: string; serverName: string; inbound: Inbound }[] = [];
    for (const s of servers) {
      for (const inb of inbounds[s.id] ?? []) {
        if (inb.enabled) rows.push({ serverId: s.id, serverName: s.name, inbound: inb });
      }
    }
    return rows;
  }, [servers, inbounds]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const body: Record<string, unknown> = {
        enabled,
        listenHost,
        port: Number(port),
      };
      if (username || password) body.auth = { username, password };
      else body.auth = { username: "", password: "" };
      body.chainServerId = chainServerId;
      body.chainInboundId = chainServerId ? chainInboundId : "";
      body.autoStart = autoStart;
      const r = await api.egressUpdate(body);
      setMsg(
        r.ok
          ? {
              kind: r.degraded ? "warn" : "ok",
              text: r.degraded
                ? `已应用，但链路目标不可用，出口降级为 direct：${r.degraded}`
                : "已应用（渲染 → sing-box check → 写入 → 重启）",
            }
          : { kind: "err", text: r.error ?? "应用失败" },
      );
      await load();
    } catch (err) {
      setMsg({ kind: "err", text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const lifecycle = async (action: "start" | "stop") => {
    setBusy(true);
    setMsg(null);
    try {
      const r = action === "start" ? await api.egressStart() : await api.egressStop();
      setMsg(r.ok ? { kind: "ok", text: action === "start" ? "已启动" : "已停止" } : { kind: "err", text: r.error ?? "操作失败" });
      await load();
    } catch (err) {
      setMsg({ kind: "err", text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const selectedServer = servers.find((s) => s.id === chainServerId);

  // HYPE-101: while the local sing-box is running the form is read-only —
  // changing settings would restart the process mid-flight and break live
  // proxying. The stop button below stays enabled so the user can always
  // get back to an editable state (no deadlock).
  const formLocked = !!status?.running;

  // HYPE-116 M4-4: the runtime status card renders FIRST (status is what
  // people check most often; the form below it is read-only while running).
  const statusCard = (
    <div className="card space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium text-zinc-300">运行状态</h2>
        <div className="flex gap-2">
          <button className="btn-ghost" disabled={busy || formLocked} onClick={() => lifecycle("start")}>
            启动本机 sing-box
          </button>
          <button className="btn-ghost" disabled={busy} onClick={() => lifecycle("stop")}>
            停止
          </button>
        </div>
      </div>
      {status ? (
        <div className="space-y-1.5 text-sm text-zinc-300">
          <div className="flex justify-between">
            <span className="text-zinc-500">本机代理</span>
            <span className={cfg?.enabled ? "text-emerald-400" : "text-zinc-400"}>
              {cfg?.enabled ? "已启用" : "未启用"}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-zinc-500">面板启动时自动拉起</span>
            <span className={cfg?.autoStart !== false ? "text-emerald-400" : "text-zinc-400"}>
              {cfg?.autoStart !== false ? "已开启" : "已关闭"}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-zinc-500">本机 sing-box</span>
            <span className={status.running ? "text-emerald-400" : "text-red-400"}>
              {status.running ? `运行中（PID ${status.pid ?? "-"}）` : "未运行"}
            </span>
          </div>
          {status.running && (
            <div className="flex justify-between">
              <span className="text-zinc-500">本次启动</span>
              <span>
                {status.startedBy === "auto" ? "自动（面板启动恢复）" : "手动"}
                {status.startedAt
                  ? ` · ${new Date(status.startedAt).toLocaleString("zh-CN", { hour12: false })}`
                  : ""}
              </span>
            </div>
          )}
          <div className="flex justify-between">
            <span className="text-zinc-500">混合入站</span>
            <span>{cfg?.enabled ? `${status.listenHost}:${status.port}` : "-"}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-zinc-500">链路目标</span>
            {status.chain === null ? (
              <span>未配置</span>
            ) : status.chain.ok ? (
              <span className="inline-flex items-center gap-1 text-emerald-400">
                <IconCheck /> {status.chain.tag}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-red-400">
                <IconCross /> {status.chain.reason}
              </span>
            )}
          </div>
          {status.degraded && (
            <div className="flex items-start gap-1.5 rounded-lg border border-amber-800/60 bg-amber-950/40 p-2 text-xs text-amber-300">
              <IconWarn className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                出口降级为 direct：{status.degraded}。发往混合端口的流量正直接从本机出网，不经代理。
              </span>
            </div>
          )}
          {status.resumeError && (
            <div className="flex items-start gap-1.5 rounded-lg border border-amber-800/60 bg-amber-950/40 p-2 text-xs text-amber-300">
              <IconWarn className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>面板启动时自动拉起失败：{status.resumeError}</span>
            </div>
          )}
          <div className="flex justify-between">
            <span className="text-zinc-500">最近配置应用</span>
            <span>
              {status.appliedAt ? new Date(status.appliedAt).toLocaleString("zh-CN", { hour12: false }) : "—"}
              {status.applyStatus ? `（${status.applyStatus === "ok" ? "成功" : "失败"}）` : ""}
            </span>
          </div>
          {status.lastError && (
            <div className="rounded-lg bg-red-950/40 p-2 text-xs text-red-400">{status.lastError}</div>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          {/* HYPE-116 M4-2: skeleton instead of the bare 加载中… line */}
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-3/5" />
        </div>
      )}
      <p className="text-xs text-zinc-600">
        停止本机 sing-box 后即可修改下方设置；保存并应用会重新启动。
      </p>
      <p className="text-xs text-zinc-600">
        使用示例（PowerShell）：<code className="text-zinc-500">$env:HTTPS_PROXY="http://127.0.0.1:{cfg?.port ?? 2080}"</code>
      </p>
    </div>
  );

  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold">本机代理</h1>
      <p className="max-w-3xl text-sm text-zinc-500">
        在本机 sing-box 实例上开放一个 HTTP + SOCKS 混合入站（127.0.0.1:端口），并把流量转发到所选远端节点
        （VLESS+Reality / Hysteria2）。本机脚本设置 <code className="text-zinc-400">http_proxy=http://127.0.0.1:端口</code>{" "}
        即可从远端服务器 IP 出网；链路目标不可用时自动降级为直连。仅监听 127.0.0.1 时不设账号密码，监听非回环地址时建议开启认证。
      </p>

      <div className="grid gap-4 lg:grid-cols-2">
        {statusCard}

        <form className="card space-y-3" onSubmit={save}>
          <h2 className="text-sm font-medium text-zinc-300">代理设置</h2>
          {formLocked && (
            <div className="rounded-lg bg-amber-950/40 p-2 text-xs text-amber-300">
              本机 sing-box 正在运行：停止后才能修改设置。
            </div>
          )}
          <div className="flex items-center gap-2">
            <input
              id="egress-enabled"
              type="checkbox"
              className="h-4 w-4"
              checked={enabled}
              disabled={formLocked}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <label htmlFor="egress-enabled" className="text-sm text-zinc-300">
              启用本机代理
            </label>
          </div>
          <div className="flex items-center gap-2">
            <input
              id="egress-autostart"
              type="checkbox"
              className="h-4 w-4"
              checked={autoStart}
              disabled={formLocked}
              onChange={(e) => setAutoStart(e.target.checked)}
            />
            <label htmlFor="egress-autostart" className="text-sm text-zinc-300">
              面板启动时自动拉起本机代理
            </label>
            <span className="text-xs text-zinc-600">重启后面板自动恢复出口代理（HYPE-112）</span>
          </div>
          <div className="grid grid-cols-1 gap-2 min-[420px]:grid-cols-3">
            <div>
              <label className="label">监听地址</label>
              <input className="input" value={listenHost} disabled={formLocked} onChange={(e) => setListenHost(e.target.value)} placeholder="127.0.0.1" />
            </div>
            <div>
              <label className="label">监听端口</label>
              <input className="input" type="number" min={1} max={65535} value={port} disabled={formLocked} onChange={(e) => setPort(e.target.value)} />
            </div>
            <div>
              <label className="label">回退出站</label>
              <input className="input" value="direct（不可用自动降级）" disabled />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">认证用户名（可选）</label>
              <input className="input" value={username} disabled={formLocked} onChange={(e) => setUsername(e.target.value)} placeholder="留空 = 无认证" />
            </div>
            <div>
              <label className="label">
                认证密码{cfg?.auth.hasPassword ? "（已设置，留空保持不变）" : "（可选）"}
              </label>
              <input
                className="input"
                type="password"
                value={password}
                disabled={formLocked}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={cfg?.auth.hasPassword ? "••••••••" : "留空 = 无认证"}
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">链路服务器</label>
              <select
                className="input"
                value={chainServerId}
                disabled={formLocked}
                onChange={(e) => { setChainServerId(e.target.value); setChainInboundId(""); }}
              >
                <option value="">（不链路，仅直连）</option>
                {servers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">链路节点</label>
              <select
                className="input"
                value={chainInboundId}
                onChange={(e) => setChainInboundId(e.target.value)}
                disabled={!chainServerId || formLocked}
              >
                <option value="">{chainServerId ? "选择节点…" : "先选择服务器"}</option>
                {(inbounds[chainServerId] ?? []).map((inb) => (
                  <option key={inb.id} value={inb.id}>
                    {inb.tag}（{inb.type === "vless" ? "VLESS" : "Hysteria2"} :{inb.listenPort}）
                  </option>
                ))}
              </select>
            </div>
          </div>
          {selectedServer?.publicHost && chainInboundId && (
            <p className="text-xs text-zinc-500">
              出口 IP：{selectedServer.publicHost}
            </p>
          )}
          {msg && (
            <div className={`text-sm ${msg.kind === "ok" ? "text-emerald-400" : msg.kind === "warn" ? "text-amber-400" : "text-red-400"}`}>
              {msg.text}
            </div>
          )}
          <div className="flex items-center gap-2">
            <button className="btn-primary" disabled={busy || formLocked}>
              {busy ? "应用中…" : formLocked ? "运行中，停止后可修改" : "保存并应用"}
            </button>
            <span className="text-xs text-zinc-600">保存即走标准 apply 流水线，失败不影响现有配置。</span>
          </div>
        </form>
      </div>

      {/* 本机实时流量洞察 (HYPE-105)：客户端 TOP + 目标 TOP，实例运行时显示 */}
      {status?.running && <LocalProxyInsights />}
    </div>
  );
}
