import { useCallback, useEffect, useState } from "react";
import { api, type Inbound, type ProxyUser, type Server } from "../api";
import SubsPage from "./Subs";

/**
 * 用户页 (HYPE-110): two hash-addressed tabs —
 *   #/users        用户管理 (default)
 *   #/users/subs   订阅管理 (moved here from the former #/subs page)
 * The App shell passes the active tab down; switching updates the hash so
 * bookmarks and in-page links keep working.
 */
export type UsersTab = "users" | "subs";

const USERS_TABS: { key: UsersTab; label: string }[] = [
  { key: "users", label: "用户" },
  { key: "subs", label: "订阅" },
];

/** Loopback addresses that can never work in a client subscription. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function fmtBytes(n: number): string {
  if (!n) return "不限";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

export default function UsersPage({ tab: activeTab = "users" }: { tab?: UsersTab } = {}) {
  const switchTab = (t: UsersTab) => {
    location.hash = t === "subs" ? "#/users/subs" : "#/users";
  };

  return (
    <div className="space-y-4">
      <div className="flex gap-1 rounded-lg border border-zinc-800 bg-zinc-900/60 p-1">
        {USERS_TABS.map((t) => (
          <button
            key={t.key}
            onClick={() => switchTab(t.key)}
            className={`rounded-md px-3 py-1.5 text-sm ${
              activeTab === t.key
                ? "bg-indigo-600/30 text-indigo-200"
                : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {activeTab === "subs" ? (
        <SubsPage />
      ) : (
        <UsersSection />
      )}
    </div>
  );
}

function UsersSection() {
  const [users, setUsers] = useState<ProxyUser[]>([]);
  const [inbounds, setInbounds] = useState<Inbound[]>([]);
  const [servers, setServers] = useState<Server[]>([]);
  const [error, setError] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<ProxyUser | null>(null);
  const [copied, setCopied] = useState("");

  // form state
  const [username, setUsername] = useState("");
  const [note, setNote] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [quotaGb, setQuotaGb] = useState("");
  const [quotaReset, setQuotaReset] = useState("none");
  const [expiresAt, setExpiresAt] = useState("");
  const [selectedInbounds, setSelectedInbounds] = useState<string[]>([]);
  const [formError, setFormError] = useState("");
  /** Result of the server resync that follows a credential rotation (HYPE-99). */
  const [rotateNote, setRotateNote] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const refresh = useCallback(async () => {
    try {
      // "" = all instances: users may hold memberships on any server
      const [u, i, s] = await Promise.all([api.users(""), api.inbounds(""), api.servers()]);
      setUsers(u);
      setInbounds(i);
      setServers(s);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const resetForm = () => {
    setUsername("");
    setNote("");
    setEnabled(true);
    setQuotaGb("");
    setQuotaReset("none");
    setExpiresAt("");
    setSelectedInbounds([]);
    setFormError("");
    setEditing(null);
  };

  const openEdit = (u: ProxyUser) => {
    resetForm();
    setEditing(u);
    setShowForm(true);
    setUsername(u.username);
    setNote(u.note ?? "");
    setEnabled(u.enabled);
    setQuotaGb(u.quotaBytes ? String(u.quotaBytes / 1024 ** 3) : "");
    setQuotaReset(u.quotaReset);
    setExpiresAt(u.expiresAt ? u.expiresAt.slice(0, 10) : "");
    setSelectedInbounds(u.memberships.map((m) => m.inboundId));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError("");
    if (!username.trim()) return setFormError("请填写用户名");
    const quotaBytes = quotaGb ? Math.round(Number(quotaGb) * 1024 ** 3) : 0;
    if (Number.isNaN(quotaBytes) || quotaBytes < 0) return setFormError("配额无效");
    const expires = expiresAt ? new Date(expiresAt + "T23:59:59").toISOString() : null;
    try {
      let userId: string;
      if (editing) {
        await api.updateUser(editing.id, {
          username,
          note: note || null,
          enabled,
          quotaBytes,
          quotaReset,
          expiresAt: expires,
        });
        await api.setUserInbounds(editing.id, selectedInbounds);
        userId = editing.id;
      } else {
        const created = await api.createUser({
          username,
          note: note || null,
          enabled,
          quotaBytes,
          quotaReset,
          expiresAt: expires,
          inboundIds: selectedInbounds,
        });
        userId = created.id;
      }
      setShowForm(false);
      resetForm();
      refresh();
      if (selectedInbounds.length) {
        // refresh to pick up new share links
        void userId;
      }
    } catch (err) {
      setFormError((err as Error).message);
    }
  };

  const copy = async (text: string, key: string) => {
    await navigator.clipboard.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied(""), 1500);
  };

  const remove = async (u: ProxyUser) => {
    if (!confirm(`确认删除用户 ${u.username}？其所有凭证将被删除。`)) return;
    await api.deleteUser(u.id);
    refresh();
  };

  const rotate = async (u: ProxyUser, inboundId: string) => {
    if (!confirm("确认重新生成该凭证？旧凭证立即失效。")) return;
    setRotateNote(null);
    const res = await api.rotate(u.id, inboundId);
    const r = res.resync;
    if (!r) {
      setRotateNote({ kind: "ok", text: "凭证已重新生成。" });
    } else if (r.ok) {
      setRotateNote({ kind: "ok", text: `凭证已重新生成，并已自动重新下发到 ${r.serverIds.length} 台服务器：${r.serverIds.join("、")}。` });
    } else {
      setRotateNote({
        kind: "err",
        text: `凭证已重新生成，但服务端配置重下发失败（${r.errors.join("；")}）。该服务器仍运行旧凭证，链路会认证失败——请到服务器页手动重新下发。`,
      });
    }
    refresh();
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">用户</h2>
        <button
          className="btn-primary"
          onClick={() => {
            if (showForm) {
              resetForm();
              setShowForm(false);
            } else {
              resetForm();
              setShowForm(true);
            }
          }}
        >
          {showForm ? "取消" : "＋ 新建用户"}
        </button>
      </div>

      {error && <div className="card text-sm text-red-400">{error}</div>}

      {rotateNote && (
        <div className={`card text-sm ${rotateNote.kind === "ok" ? "text-emerald-400" : "text-red-400"}`}>
          {rotateNote.text}
        </div>
      )}

      {showForm && (
        <form onSubmit={submit} className="card space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label className="label">用户名</label>
              <input
                className="input"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="alice"
              />
            </div>
            <div>
              <label className="label">备注</label>
              <input
                className="input"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="可选"
              />
            </div>
            <div>
              <label className="label">到期时间（留空永久）</label>
              <input
                className="input"
                type="date"
                value={expiresAt}
                onChange={(e) => setExpiresAt(e.target.value)}
              />
            </div>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label className="label">流量配额（GB，0 或留空不限）</label>
              <input
                className="input"
                value={quotaGb}
                onChange={(e) => setQuotaGb(e.target.value)}
                placeholder="100"
              />
            </div>
            <div>
              <label className="label">配额重置周期</label>
              <select
                className="input"
                value={quotaReset}
                onChange={(e) => setQuotaReset(e.target.value)}
              >
                <option value="none">不重置</option>
                <option value="daily">每日</option>
                <option value="monthly">每月</option>
              </select>
            </div>
            <div className="flex items-end">
              <label className="flex items-center gap-2 text-sm text-zinc-300">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                  className="size-4 accent-indigo-600"
                />
                启用该用户
              </label>
            </div>
          </div>

          <div>
            <label className="label">可用的入站（多选，每个关联自动生成一份协议凭证）</label>
            <div className="flex flex-wrap gap-2">
              {inbounds.length === 0 && (
                <span className="text-sm text-zinc-500">
                  尚无入站，请先到「节点」页创建（保存后勾选才生效）
                </span>
              )}
              {inbounds.map((inb) => (
                <label
                  key={inb.id}
                  className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-1.5 text-sm ${
                    selectedInbounds.includes(inb.id)
                      ? "border-indigo-500 bg-indigo-950/40 text-indigo-200"
                      : "border-zinc-700 text-zinc-300"
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={selectedInbounds.includes(inb.id)}
                    onChange={(e) =>
                      setSelectedInbounds((prev) =>
                        e.target.checked
                          ? [...prev, inb.id]
                          : prev.filter((id) => id !== inb.id),
                      )
                    }
                    className="size-4 accent-indigo-600"
                  />
                  {inb.tag}
                  <span className="text-xs text-zinc-500">
                    {servers.find((s) => s.id === inb.serverId)?.name ?? inb.serverId} · {inb.type === "vless" ? "VLESS" : "HY2"}:{inb.listenPort}
                  </span>
                </label>
              ))}
            </div>
          </div>

          {formError && <div className="text-sm text-red-400">{formError}</div>}
          <div className="flex gap-2">
            <button className="btn-primary">{editing ? "保存修改" : "创建用户"}</button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => {
                resetForm();
                setShowForm(false);
              }}
            >
              取消
            </button>
          </div>
        </form>
      )}

      <div className="space-y-3">
        {users.length === 0 && (
          <div className="card text-center text-zinc-500">还没有用户，点击右上角「新建用户」</div>
        )}
        {users.map((u) => (
          <div key={u.id} className="card">
            <div className="flex flex-wrap items-center gap-3">
              <span className="font-medium text-zinc-100">{u.username}</span>
              {u.enabled ? <span className="badge-green">启用</span> : <span className="badge-gray">禁用</span>}
              {u.expiresAt && (
                <span className={u.expired ? "badge-red" : "badge-amber"}>
                  {u.expired ? "已过期" : `到期 ${u.expiresAt.slice(0, 10)}`}
                </span>
              )}
              <span className="text-xs text-zinc-500">
                配额 {fmtBytes(u.quotaBytes)}
                {u.quotaReset !== "none" && `（${u.quotaReset === "daily" ? "每日" : "每月"}重置）`}
              </span>
              {u.note && <span className="text-xs text-zinc-500">备注：{u.note}</span>}
              <div className="ml-auto flex gap-2">
                <button className="btn-ghost" onClick={() => openEdit(u)}>
                  编辑
                </button>
                <button
                  className="btn-ghost"
                  onClick={async () => {
                    await api.updateUser(u.id, { enabled: !u.enabled });
                    refresh();
                  }}
                >
                  {u.enabled ? "禁用" : "启用"}
                </button>
                <button className="btn-danger" onClick={() => remove(u)}>
                  删除
                </button>
              </div>
            </div>

            {u.memberships.length > 0 && (
              <div className="mt-3 space-y-2">
                {u.memberships.map((m) => (
                  <div
                    key={m.inboundId}
                    className="flex items-center gap-2 rounded-lg bg-zinc-950/60 px-3 py-2"
                  >
                    <span className="badge badge-gray">{m.tag}</span>
                    {m.publicHost && LOOPBACK_HOSTS.has(m.publicHost.trim().toLowerCase()) && (
                      <span
                        className="shrink-0 badge badge-amber"
                        title="所属服务器出口地址是 127.0.0.1，客户端无法连接该节点；请在「服务器」页修改出口或改用远程实例的节点"
                      >
                        127.0.0.1 不可连
                      </span>
                    )}
                    <code className="min-w-0 flex-1 truncate font-mono text-xs text-zinc-400">
                      {m.shareLink ?? "（无链接）"}
                    </code>
                    {m.shareLink && (
                      <>
                        <button
                          className="btn-ghost shrink-0"
                          onClick={() => copy(m.shareLink!, `${u.id}:${m.inboundId}`)}
                        >
                          {copied === `${u.id}:${m.inboundId}` ? "已复制" : "复制链接"}
                        </button>
                        <button
                          className="btn-ghost shrink-0"
                          onClick={() => rotate(u, m.inboundId)}
                          title="重新生成该协议凭证"
                        >
                          重置凭证
                        </button>
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
