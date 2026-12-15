import { useEffect, useState } from "react";
import { api } from "../api";
import type { BootstrapProgress, ServerDrift } from "../api";
import { useServers, TestBadge, type ServerRow } from "../servers";

/** Full-screen guided setup shown until the first admin account exists. */
export function SetupWizard({ onDone }: { onDone: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== confirm) {
      setError("两次输入的密码不一致");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.setup(username, password);
      onDone();
    } catch (err) {
      setError((err as Error).message || "初始化失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <form onSubmit={submit} className="card w-full max-w-md space-y-4">
        <div>
          <div className="flex items-center gap-2 text-xl font-semibold">
            <span>🍥</span>
            <span>Totoro Panel</span>
          </div>
          <h1 className="mt-3 text-base font-medium text-zinc-200">首次使用，创建管理员账号</h1>
          <p className="mt-1 text-sm text-zinc-500">
            该账号将用于登录面板。密码至少 8 位。
          </p>
        </div>
        <div>
          <label className="label">用户名</label>
          <input
            className="input"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="3-32 位字母数字或 _.-"
            autoFocus
          />
        </div>
        <div>
          <label className="label">密码</label>
          <input
            className="input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="至少 8 位"
          />
        </div>
        <div>
          <label className="label">确认密码</label>
          <input
            className="input"
            type="password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </div>
        {error && <div className="text-sm text-red-400">{error}</div>}
        <button className="btn-primary w-full justify-center" disabled={busy}>
          {busy ? "创建中…" : "创建并进入面板"}
        </button>
      </form>
    </div>
  );
}

type Draft = {
  name: string;
  type: "local" | "ssh";
  publicHost: string;
  host: string;
  port: string;
  username: string;
  authMode: "ssh-config" | "password" | "private-key";
  password: string;
  privateKey: string;
  passphrase: string;
  notes: string;
};

const EMPTY_DRAFT: Draft = {
  name: "",
  type: "ssh",
  publicHost: "",
  host: "",
  port: "22",
  username: "root",
  authMode: "ssh-config",
  password: "",
  privateKey: "",
  passphrase: "",
  notes: "",
};

function draftFrom(s: ServerRow): Draft {
  return {
    name: s.name,
    type: s.type,
    publicHost: s.publicHost,
    host: s.host ?? "",
    port: String(s.port ?? 22),
    username: s.username ?? "root",
    authMode: s.authMode,
    password: "",
    privateKey: "",
    passphrase: "",
    notes: s.notes ?? "",
  };
}

const AUTH_MODE_LABEL: Record<Draft["authMode"], string> = {
  "ssh-config": "使用本机 ~/.ssh/config（别名 / 密钥）",
  password: "密码登录",
  "private-key": "私钥登录",
};

const STEP_LABEL: Record<string, string> = {
  "inbound:vless": "创建 VLESS+Reality 入站",
  "inbound:hysteria2": "创建 Hysteria2 入站",
  user: "创建默认代理用户",
  install: "远端安装 sing-box",
  deploy: "渲染并部署配置",
};

function stepLabel(step: string): string {
  return STEP_LABEL[step] ?? step;
}

/**
 * Label of the step currently being worked on: the first step of the
 * wizard's canonical order that has not reported back yet. Steps may be
 * skipped (e.g. deployAfter=false never reports deploy), so fall back to a
 * generic label when everything reported is done or the protocol set is
 * unknown.
 */
function nextPendingStep(serverId: string, steps: BootstrapStepView[]): string {
  void serverId;
  const reported = new Set(steps.map((s) => s.step));
  const order = ["inbound:vless", "inbound:hysteria2", "user", "install", "deploy"];
  for (const s of order) {
    if (!reported.has(s)) return s;
  }
  return "deploy";
}

type BootstrapStepView = { step: string; ok: boolean; detail: string };

/**
 * Post-create wizard: drives POST /bootstrap for a just-registered server.
 * The endpoint returns immediately (run continues in the background); while
 * it runs, the wizard polls GET /bootstrap-progress (~1.5s) and streams the
 * step list as each sub-step lands, instead of showing a bare “执行中”.
 */
function BootstrapWizard({
  server,
  onClose,
  onFinished,
}: {
  server: ServerRow;
  onClose: () => void;
  onFinished: (ok: boolean) => void;
}) {
  const [protocols, setProtocols] = useState<{ vless: boolean; hysteria2: boolean }>({
    vless: true,
    hysteria2: true,
  });
  const [vlessPort, setVlessPort] = useState("443");
  const [hy2Port, setHy2Port] = useState("36712");
  const [username, setUsername] = useState("");
  const [deployAfter, setDeployAfter] = useState(true);
  const [running, setRunning] = useState(false);
  const [steps, setSteps] = useState<BootstrapStepView[] | null>(null);
  const [ok, setOk] = useState(false);
  const [error, setError] = useState("");

  // Poll progress while the background run is active: paint every completed
  // step as it lands, flip to the terminal view on done/error.
  useEffect(() => {
    if (!running) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const r = await api.bootstrapProgress(server.id);
        if (!alive) return;
        if (r.progress && r.progress.steps.length) {
          setSteps(r.progress.steps.map((s) => ({ step: s.step, ok: s.ok, detail: s.detail })));
        }
        if (!r.running && r.progress) {
          // terminal frame: reflect the real result
          setRunning(false);
          setSteps(r.progress.steps.map((s) => ({ step: s.step, ok: s.ok, detail: s.detail })));
          const failed = r.progress.status === "error";
          setOk(!failed);
          setError(failed ? (r.progress.message ?? "接入向导执行失败") : "");
          onFinished(!failed);
          return; // stop polling
        }
      } catch {
        /* transient — keep polling */
      }
      if (alive) timer = setTimeout(poll, 1500);
    };
    void poll();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, server.id]);

  const submit = async () => {
    setError("");
    try {
      const chosen: ("vless" | "hysteria2")[] = [];
      if (protocols.vless) chosen.push("vless");
      if (protocols.hysteria2) chosen.push("hysteria2");
      if (!chosen.length) {
        setError("至少选择一种协议");
        return;
      }
      await api.bootstrap(server.id, {
        protocols: chosen,
        vlessPort: protocols.vless ? Number(vlessPort) || 443 : undefined,
        hy2Port: protocols.hysteria2 ? Number(hy2Port) || 36712 : undefined,
        adminUsername: username.trim() || undefined,
        deployAfter,
      });
      // request accepted -> background run started; switch to the live view
      setSteps([]);
      setRunning(true);
    } catch (err) {
      setError((err as Error).message || "接入向导执行失败");
    }
  };

  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/60 p-4">
      <div className="card w-full max-w-lg space-y-4">
        <div>
          <h2 className="text-base font-semibold">接入向导 — {server.name}</h2>
          <p className="mt-1 text-sm text-zinc-500">
            自动创建默认入站（自动生成密钥/证书）、默认代理用户，并渲染部署配置。已存在的同名节点/用户会跳过，不会覆盖。
          </p>
        </div>

        {!steps && (
          <div className="space-y-3">
            <div className="flex gap-4">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={protocols.vless}
                  onChange={(e) => setProtocols({ ...protocols, vless: e.target.checked })}
                />
                VLESS + Reality
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={protocols.hysteria2}
                  onChange={(e) => setProtocols({ ...protocols, hysteria2: e.target.checked })}
                />
                Hysteria2
              </label>
            </div>
            {protocols.vless && (
              <div>
                <label className="label">VLESS 端口</label>
                <input className="input" value={vlessPort} onChange={(e) => setVlessPort(e.target.value)} />
              </div>
            )}
            {protocols.hysteria2 && (
              <div>
                <label className="label">Hysteria2 端口</label>
                <input className="input" value={hy2Port} onChange={(e) => setHy2Port(e.target.value)} />
              </div>
            )}
            <div>
              <label className="label">默认代理用户名（默认使用面板管理员）</label>
              <input
                className="input"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="admin"
              />
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={deployAfter}
                onChange={(e) => setDeployAfter(e.target.checked)}
              />
              完成后立即渲染并部署配置
            </label>
            {server.type === "ssh" && deployAfter && (
              <p className="text-xs text-amber-400/80">
                将通过 SSH 在远端安装（如缺失）sing-box 并部署配置，耗时取决于网络。
              </p>
            )}
            {error && <div className="text-sm text-red-400">{error}</div>}
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-ghost" onClick={onClose} disabled={running}>
                取消
              </button>
              <button className="btn-primary" onClick={submit} disabled={running}>
                {running ? "执行中…" : "开始接入"}
              </button>
            </div>
          </div>
        )}

        {steps && (
          <div className="space-y-2">
            {steps.map((s) => (
              <div key={s.step} className="flex items-start gap-2 text-sm">
                <span className={s.ok ? "text-emerald-400" : "text-red-400"}>{s.ok ? "✓" : "✗"}</span>
                <div className="min-w-0">
                  <span className="text-zinc-300">{stepLabel(s.step)}</span>
                  <span className="ml-2 break-all text-xs text-zinc-500">{s.detail}</span>
                </div>
              </div>
            ))}
            {running && (
              <div className="flex items-center gap-2 text-sm text-zinc-300">
                <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-zinc-500 border-t-transparent" />
                <span>
                  {steps.length
                    ? `正在执行：${stepLabel(nextPendingStep(server.id, steps))}`
                    : "正在启动接入向导…"}
                </span>
              </div>
            )}
            {!running && (
              <p className={`text-sm ${ok ? "text-emerald-400" : "text-red-400"}`}>
                {ok
                  ? "接入完成，可在节点/用户页查看并获取分享链接。"
                  : "接入未全部完成：已创建的对象会保留，修复后重试即可从断点继续。"}
              </p>
            )}
            <div className="flex justify-end">
              <button className="btn-primary" onClick={onClose} disabled={running}>
                {running ? "后台执行中，可关闭弹窗" : "完成"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default function ServersPage() {
  const { servers: allServers, error, loading, refresh } = useServers();
  // HYPE-100: the panel-managed local sing-box is not a remote server to
  // onboard/edit — it lives behind the 本机代理 page, so hide it here.
  const servers = allServers.filter((s) => s.type !== "local");
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<ServerRow | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [formError, setFormError] = useState("");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [testing, setTesting] = useState<Record<string, string | undefined>>({});
  const [wizardFor, setWizardFor] = useState<ServerRow | null>(null);
  const [bootstrapped, setBootstrapped] = useState<Record<string, boolean>>({});
  // HYPE-109: credential drift per server — drives the 配置滞后 marker.
  const [driftByServer, setDriftByServer] = useState<Record<string, ServerDrift>>({});

  const refreshDrift = () => {
    api.configDrift().then(
      (r) => setDriftByServer(Object.fromEntries(r.servers.map((d) => [d.serverId, d]))),
      () => undefined,
    );
  };

  useEffect(() => {
    refreshDrift();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openCreate = () => {
    setEditing(null);
    setDraft(EMPTY_DRAFT);
    setFormError("");
    setShowForm(true);
  };

  const openEdit = (s: ServerRow) => {
    setEditing(s);
    setDraft(draftFrom(s));
    setFormError("");
    setShowForm(true);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError("");
    const secret: Record<string, string> = {};
    if (draft.authMode === "password" && draft.password) secret.password = draft.password;
    if (draft.authMode === "private-key" && draft.privateKey) {
      secret.privateKey = draft.privateKey;
      if (draft.passphrase) secret.passphrase = draft.passphrase;
    }
    const body = {
      name: draft.name.trim(),
      type: draft.type,
      publicHost: draft.publicHost.trim() || draft.host.trim() || "127.0.0.1",
      host: draft.type === "ssh" ? draft.host.trim() : null,
      port: draft.type === "ssh" ? Number(draft.port) || 22 : null,
      username: draft.type === "ssh" ? draft.username.trim() || "root" : null,
      authMode: draft.type === "ssh" ? draft.authMode : "ssh-config",
      ...(draft.type === "ssh" && Object.keys(secret).length ? { secret } : {}),
      notes: draft.notes.trim() || null,
    };
    try {
      if (editing) {
        await api.updateServer(editing.id, body);
        setMessage({ kind: "ok", text: `服务器 ${body.name} 已更新` });
      } else {
        await api.createServer(body);
        setMessage({ kind: "ok", text: `服务器 ${body.name} 已添加` });
      }
      setShowForm(false);
      refresh();
    } catch (err) {
      setFormError((err as Error).message);
    }
  };

  const doTest = async (s: ServerRow) => {
    setTesting((t) => ({ ...t, [s.id]: "testing" }));
    setMessage(null);
    try {
      const r = await api.sshTest(s.id);
      setTesting((t) => ({ ...t, [s.id]: r.message ?? "ok" }));
      setMessage({ kind: "ok", text: `${s.name}：${r.message}` });
    } catch (err) {
      const msg = (err as Error).message;
      setTesting((t) => ({ ...t, [s.id]: msg }));
      setMessage({ kind: "err", text: `${s.name}：${msg}` });
    } finally {
      refresh();
    }
  };

  const doDelete = async (s: ServerRow) => {
    if (!confirm(`确定删除服务器「${s.name}」？`)) return;
    try {
      await api.deleteServer(s.id);
      refresh();
    } catch (err) {
      setMessage({ kind: "err", text: (err as Error).message });
    }
  };

  // Fetch each server's bootstrap state once for the wizard badge.
  const refreshBootstrapState = () => {
    for (const s of servers) {
      api.bootstrapState(s.id).then(
        (st) => setBootstrapped((b) => ({ ...b, [s.id]: st.bootstrapped })),
        () => undefined,
      );
    }
  };

  const openWizard = (s: ServerRow) => {
    setMessage(null);
    setWizardFor(s);
  };

  const sshServers = servers.filter((s) => s.type === "ssh");

  // Keep the bootstrap badge fresh: fetch on mount and after each refresh.
  useEffect(() => {
    let alive = true;
    for (const s of servers) {
      api.bootstrapState(s.id).then(
        (st) => {
          if (alive) setBootstrapped((b) => ({ ...b, [s.id]: st.bootstrapped }));
        },
        () => undefined,
      );
    }
    return () => {
      alive = false;
    };
  }, [servers]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold">服务器</h1>
          <p className="text-sm text-zinc-500">
            管理代理服务器。SSH 认证支持本机 ~/.ssh/config、密码或私钥（凭据加密存储）。
          </p>
        </div>
        <button className="btn-primary" onClick={openCreate}>
          + 添加服务器
        </button>
      </div>

      {message && (
        <div className={`card break-all font-mono text-xs ${message.kind === "ok" ? "text-emerald-400" : "text-red-400"}`}>
          {message.text}
        </div>
      )}
      {error && <div className="card text-sm text-red-400">{error}</div>}
      {loading && <div className="card text-zinc-500">加载中…</div>}

      {!loading && (
        <div className="space-y-3">
          {servers.map((s) => (
            <div key={s.id} className="card">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{s.name}</span>
                    {/* HYPE-100: local instances are filtered out above; the
                        badge stays correct for any legacy local rows. */}
                    <span className={s.type === "local" ? "badge-amber" : "badge-green"}>
                      {s.type === "local" ? "本地实例" : "SSH 远程"}
                    </span>
                    {/* HYPE-109: drift marker — hover shows why + when detected. */}
                    {driftByServer[s.id]?.drifted && (
                      <span
                        className="badge-red"
                        title={
                          `凭证在最后成功下发之后又被修改，运行中的 sing-box 可能仍持有旧凭证。` +
                          `受影响节点：${driftByServer[s.id].affectedTags.join(", ") || "-"}；` +
                          `凭证变更时间 ${driftByServer[s.id].lastCredentialChange ? new Date(driftByServer[s.id].lastCredentialChange!).toLocaleString("zh-CN", { hour12: false }) : "-"}`
                        }
                      >
                        配置滞后
                      </span>
                    )}
                    <TestBadge server={s} />
                  </div>
                  <p className="mt-1 font-mono text-xs text-zinc-500">
                    {s.type === "ssh"
                      ? `${s.username ?? "root"}@${s.host}:${s.port ?? 22}（auth: ${AUTH_MODE_LABEL[s.authMode] ?? s.authMode}）`
                      : "面板本机 sing-box（127.0.0.1）"}
                    {s.publicHost ? ` · 出口 ${s.publicHost}` : ""}
                  </p>
                  {["127.0.0.1", "::1", "localhost"].includes((s.publicHost || "").trim().toLowerCase()) && (
                    <p className="mt-1 text-xs text-amber-400">
                      ⚠ 出口地址为 127.0.0.1：该实例名下节点在客户端侧不可连。若面板跑在服务器本机，请把「客户端出口地址」改为真实公网 IP；否则不要把该实例的节点勾给订阅用户。
                    </p>
                  )}
                  {s.type === "ssh" && s.authMode !== "ssh-config" && (
                    <p className="mt-1 text-xs text-zinc-500">
                      已存凭据：{s.hasSecret ? s.secretFingerprint ?? "已设置" : "未设置"}
                    </p>
                  )}
                  {s.notes && <p className="mt-1 text-xs text-zinc-500">{s.notes}</p>}
                  {testing[s.id] && testing[s.id] !== "testing" && (
                    <pre className="mt-2 max-w-full overflow-x-auto rounded-lg bg-zinc-900 p-2 font-mono text-xs text-zinc-300">
                      {testing[s.id]}
                    </pre>
                  )}
                  {s.lastTestMessage && !testing[s.id] && (
                    <pre className="mt-2 max-w-full overflow-x-auto rounded-lg bg-zinc-900 p-2 font-mono text-xs text-zinc-300">
                      {s.lastTestMessage}
                    </pre>
                  )}
                </div>
                <div className="flex shrink-0 gap-2">
                  {s.type === "ssh" && (
                    <a className="btn-ghost" href={`#/servers/${encodeURIComponent(s.id)}`}>
                      详情
                    </a>
                  )}
                  <button
                    className={bootstrapped[s.id] ? "btn-ghost" : "btn-primary"}
                    onClick={() => openWizard(s)}
                  >
                    {bootstrapped[s.id] ? "重新接入" : "接入向导"}
                  </button>
                  {s.type === "ssh" && (
                    <button
                      className="btn-ghost"
                      onClick={() => doTest(s)}
                      disabled={testing[s.id] === "testing"}
                    >
                      {testing[s.id] === "testing" ? "测试中…" : "SSH 连接测试"}
                    </button>
                  )}
                  <button className="btn-ghost" onClick={() => openEdit(s)}>
                    编辑
                  </button>
                  {s.type !== "local" && (
                    <button className="btn-danger" onClick={() => doDelete(s)}>
                      删除
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
          {servers.length === 0 && !loading && (
            <div className="card text-zinc-500">还没有远程服务器，点击右上角添加。面板本机的 sing-box 在「本机代理」页管理。</div>
          )}
        </div>
      )}

      {showForm && (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/60 p-4" onClick={() => setShowForm(false)}>
          <form
            className="card w-full max-w-lg space-y-4"
            onClick={(e) => e.stopPropagation()}
            onSubmit={submit}
          >
            <h2 className="text-base font-semibold">{editing ? "编辑服务器" : "添加服务器"}</h2>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="label">名称 *</label>
                <input
                  className="input"
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  placeholder="如 vultr"
                  autoFocus
                />
              </div>
              <div>
                <label className="label">类型</label>
                {/* HYPE-100: only SSH servers are creatable here — the local
                    instance is panel-managed and shown on the 本机代理 page. */}
                <input className="input" value="SSH 远程服务器" disabled />
              </div>
            </div>
            {draft.type === "ssh" && (
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label className="label">SSH 主机（别名或 IP）*</label>
                  <input
                    className="input"
                    value={draft.host}
                    onChange={(e) => setDraft({ ...draft, host: e.target.value })}
                    placeholder="如 vultr（~/.ssh/config 别名）或 1.2.3.4"
                  />
                </div>
                <div>
                  <label className="label">端口</label>
                  <input
                    className="input"
                    value={draft.port}
                    onChange={(e) => setDraft({ ...draft, port: e.target.value })}
                  />
                </div>
                <div>
                  <label className="label">用户名</label>
                  <input
                    className="input"
                    value={draft.username}
                    onChange={(e) => setDraft({ ...draft, username: e.target.value })}
                  />
                </div>
                <div>
                  <label className="label">认证方式</label>
                  <select
                    className="input"
                    value={draft.authMode}
                    onChange={(e) => setDraft({ ...draft, authMode: e.target.value as Draft["authMode"] })}
                  >
                    <option value="ssh-config">~/.ssh/config</option>
                    <option value="password">密码</option>
                    <option value="private-key">私钥</option>
                  </select>
                </div>
                {draft.authMode === "password" && (
                  <div className="col-span-3">
                    <label className="label">SSH 密码{editing?.hasSecret ? "（留空保持不变）" : ""}</label>
                    <input
                      className="input"
                      type="password"
                      value={draft.password}
                      onChange={(e) => setDraft({ ...draft, password: e.target.value })}
                      autoComplete="new-password"
                    />
                  </div>
                )}
                {draft.authMode === "private-key" && (
                  <>
                    <div className="col-span-3">
                      <label className="label">私钥（OpenSSH PEM）{editing?.hasSecret ? "（留空保持不变）" : ""}</label>
                      <textarea
                        className="input font-mono"
                        rows={5}
                        value={draft.privateKey}
                        onChange={(e) => setDraft({ ...draft, privateKey: e.target.value })}
                        placeholder={"-----BEGIN OPENSSH PRIVATE KEY-----\n…\n-----END OPENSSH PRIVATE KEY-----"}
                      />
                    </div>
                    <div className="col-span-3">
                      <label className="label">私钥口令（可选）</label>
                      <input
                        className="input"
                        type="password"
                        value={draft.passphrase}
                        onChange={(e) => setDraft({ ...draft, passphrase: e.target.value })}
                        autoComplete="new-password"
                      />
                    </div>
                  </>
                )}
                <div className="col-span-2">
                  <label className="label">客户端出口地址（分享链接用）</label>
                  <input
                    className="input"
                    value={draft.publicHost}
                    onChange={(e) => setDraft({ ...draft, publicHost: e.target.value })}
                    placeholder="留空则使用 SSH 主机"
                  />
                </div>
              </div>
            )}
            <div>
              <label className="label">备注</label>
              <textarea
                className="input"
                rows={2}
                value={draft.notes}
                onChange={(e) => setDraft({ ...draft, notes: e.target.value })}
              />
            </div>
            {formError && <div className="text-sm text-red-400">{formError}</div>}
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-ghost" onClick={() => setShowForm(false)}>
                取消
              </button>
              <button type="submit" className="btn-primary">
                {editing ? "保存" : "添加"}
              </button>
            </div>
          </form>
        </div>
      )}
      {/* keep sshServers referenced for potential future summary bar */}
      <span className="hidden">{sshServers.length}</span>

      {wizardFor && (
        <BootstrapWizard
          server={wizardFor}
          onClose={() => {
            setWizardFor(null);
            refresh();
            refreshBootstrapState();
          }}
          onFinished={() => refreshBootstrapState()}
        />
      )}
    </div>
  );
}
