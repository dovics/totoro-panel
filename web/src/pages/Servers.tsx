import { useState } from "react";
import { api } from "../api";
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

export default function ServersPage() {
  const { servers, error, loading, refresh } = useServers();
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<ServerRow | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [formError, setFormError] = useState("");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [testing, setTesting] = useState<Record<string, string | undefined>>({});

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

  const sshServers = servers.filter((s) => s.type === "ssh");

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
                    <span className={s.type === "local" ? "badge-amber" : "badge-green"}>
                      {s.type === "local" ? "本地实例" : "SSH 远程"}
                    </span>
                    <TestBadge server={s} />
                  </div>
                  <p className="mt-1 font-mono text-xs text-zinc-500">
                    {s.type === "ssh"
                      ? `${s.username ?? "root"}@${s.host}:${s.port ?? 22}（auth: ${AUTH_MODE_LABEL[s.authMode] ?? s.authMode}）`
                      : "面板本机 sing-box（127.0.0.1）"}
                    {s.publicHost ? ` · 出口 ${s.publicHost}` : ""}
                  </p>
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
          {servers.length === 0 && <div className="card text-zinc-500">还没有服务器，点击右上角添加。</div>}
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
                <select
                  className="input"
                  value={draft.type}
                  onChange={(e) => setDraft({ ...draft, type: e.target.value as "local" | "ssh" })}
                >
                  <option value="ssh">SSH 远程服务器</option>
                  <option value="local">本地实例</option>
                </select>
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
            {draft.type === "local" && (
              <div>
                <label className="label">客户端出口地址</label>
                <input
                  className="input"
                  value={draft.publicHost}
                  onChange={(e) => setDraft({ ...draft, publicHost: e.target.value })}
                  placeholder="127.0.0.1"
                />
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
    </div>
  );
}
