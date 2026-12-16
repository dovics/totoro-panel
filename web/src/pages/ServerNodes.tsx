import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type Inbound, type ProxyUser, type Server, type ServerDrift } from "../api";
import { useConfirm } from "../components/ui";

/**
 * HYPE-110: the node (inbound) inventory lives inside the server detail
 * page now. This section is NodesPage scoped to one server — same CRUD
 * surface (create / edit / enable / delete), plus two columns the global
 * list could not show well:
 *  - 下发状态: credential-drift report (HYPE-99) marks nodes whose config
 *    still needs a re-apply after credential changes
 *  - 用户关联: which proxy users hold a membership on the node
 */

type Protocol = "vless" | "hysteria2";

/** Loopback addresses that can never work in a client subscription. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function isLoopbackPublicHost(s: Server): boolean {
  return LOOPBACK_HOSTS.has((s.publicHost || "").trim().toLowerCase());
}

const DEFAULT_VLESS = {
  serverName: "www.microsoft.com",
  realityPrivateKey: "",
  realityPublicKey: "",
  shortIds: [] as string[],
};

const DEFAULT_HY2 = {
  masquerade: "https://www.bing.com",
  obfsPassword: "",
  upMbps: undefined as number | undefined,
  downMbps: undefined as number | undefined,
};

export default function ServerNodesSection({ server }: { server: Server }) {
  // HYPE-116 M4-2: native confirm() replaced by the shared ConfirmDialog.
  const confirm = useConfirm();
  const [inbounds, setInbounds] = useState<Inbound[]>([]);
  const [users, setUsers] = useState<ProxyUser[]>([]);
  const [drift, setDrift] = useState<ServerDrift | null>(null);
  const [error, setError] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Inbound | null>(null);

  const [tag, setTag] = useState("");
  const [protocol, setProtocol] = useState<Protocol>("vless");
  const [port, setPort] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [vlessCfg, setVlessCfg] = useState({ ...DEFAULT_VLESS });
  const [hy2Cfg, setHy2Cfg] = useState({ ...DEFAULT_HY2 });
  const [formError, setFormError] = useState("");

  const loopbackExit = isLoopbackPublicHost(server);

  /** inboundId → usernames holding a membership on it */
  const usersByInbound = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const u of users) {
      for (const m of u.memberships ?? []) {
        const list = map.get(m.inboundId) ?? [];
        list.push(u.username);
        map.set(m.inboundId, list);
      }
    }
    return map;
  }, [users]);

  /** Tags whose rendered credential differs from the running config. */
  const driftedTags = useMemo(() => new Set(drift?.affectedTags ?? []), [drift]);

  const refresh = useCallback(async () => {
    try {
      const [inbs, us, driftReport] = await Promise.all([
        api.inbounds(server.id),
        api.users(""),
        api.configDrift(),
      ]);
      setInbounds(inbs);
      setUsers(us);
      setDrift(driftReport.servers.find((d) => d.serverId === server.id) ?? null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [server.id]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const resetForm = () => {
    setTag("");
    setProtocol("vless");
    setPort("");
    setEnabled(true);
    setVlessCfg({ ...DEFAULT_VLESS });
    setHy2Cfg({ ...DEFAULT_HY2 });
    setFormError("");
    setEditing(null);
  };

  const openEdit = (inb: Inbound) => {
    resetForm();
    setEditing(inb);
    setShowForm(true);
    setTag(inb.tag);
    setProtocol(inb.type);
    setPort(String(inb.listenPort));
    setEnabled(inb.enabled);
    if (inb.type === "vless") {
      setVlessCfg({
        serverName: (inb.config.serverName as string) ?? DEFAULT_VLESS.serverName,
        realityPrivateKey: (inb.config.realityPrivateKey as string) ?? "",
        realityPublicKey: (inb.config.realityPublicKey as string) ?? "",
        shortIds: (inb.config.shortIds as string[]) ?? [],
      });
    } else {
      setHy2Cfg({
        masquerade: (inb.config.masquerade as string) ?? DEFAULT_HY2.masquerade,
        obfsPassword: (inb.config.obfsPassword as string) ?? "",
        upMbps: inb.config.upMbps as number | undefined,
        downMbps: inb.config.downMbps as number | undefined,
      });
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError("");
    const portNum = Number(port);
    if (!tag.trim()) return setFormError("请填写节点标签");
    if (!portNum || portNum < 1 || portNum > 65535) return setFormError("端口无效");

    const config = protocol === "vless" ? vlessCfg : hy2Cfg;
    try {
      if (editing) {
        await api.updateInbound(editing.id, { tag, listenPort: portNum, enabled, config });
      } else {
        await api.createInbound({
          serverId: server.id,
          tag,
          type: protocol,
          listenPort: portNum,
          enabled,
          config,
        });
      }
      setShowForm(false);
      resetForm();
      refresh();
    } catch (err) {
      setFormError((err as Error).message);
    }
  };

  const toggle = async (inb: Inbound) => {
    await api.updateInbound(inb.id, { enabled: !inb.enabled });
    refresh();
  };

  const remove = async (inb: Inbound) => {
    const ok = await confirm({
      title: `删除入站 ${inb.tag}`,
      message: "该入站上的用户凭证将一并删除，客户端对应节点立即失效。",
      confirmLabel: "删除",
      tone: "danger",
    });
    if (!ok) return;
    await api.deleteInbound(inb.id);
    refresh();
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">节点（入站）— {server.name}</h2>
          <p className="text-sm text-zinc-500">
            该服务器上的入站节点；修改后需在「概览与部署」页生成并远程部署才生效。
          </p>
        </div>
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
          {showForm ? "取消" : "＋ 新建入站"}
        </button>
      </div>

      {loopbackExit && (
        <div className="card text-xs text-amber-400">
          注意：该实例出口地址为 127.0.0.1，其名下节点在客户端侧不可连。请先在服务器列表「编辑」里把「客户端出口地址」改为真实公网 IP。
        </div>
      )}

      {error && <div className="card text-sm text-red-400">{error}</div>}
      {drift?.drifted && (
        <div className="card text-xs text-amber-400">
          凭证变更尚未下发：{drift.affectedTags.join("、")} 的运行配置落后于面板数据，代理链路可能认证失败。请到「概览与部署」执行「生成并远程部署」。
        </div>
      )}

      {showForm && (
        <form onSubmit={submit} className="card space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label className="label">标签（sing-box inbound tag）</label>
              <input
                className="input"
                value={tag}
                onChange={(e) => setTag(e.target.value)}
                placeholder="vless-reality"
              />
            </div>
            <div>
              <label className="label">协议</label>
              <select
                className="input"
                value={protocol}
                onChange={(e) => setProtocol(e.target.value as Protocol)}
                disabled={!!editing}
              >
                <option value="vless">VLESS + Reality + Vision</option>
                <option value="hysteria2">Hysteria2</option>
              </select>
            </div>
            <div>
              <label className="label">监听端口</label>
              <input
                className="input"
                value={port}
                onChange={(e) => setPort(e.target.value)}
                placeholder="443"
              />
            </div>
          </div>

          {protocol === "vless" ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="label">目标站 SNI（Reality 借用的真实站点）</label>
                <input
                  className="input"
                  value={vlessCfg.serverName}
                  onChange={(e) => setVlessCfg({ ...vlessCfg, serverName: e.target.value })}
                  placeholder="www.microsoft.com"
                />
              </div>
              <div>
                <label className="label">shortId（逗号分隔，留空自动生成）</label>
                <input
                  className="input"
                  value={vlessCfg.shortIds.join(",")}
                  onChange={(e) =>
                    setVlessCfg({
                      ...vlessCfg,
                      shortIds: e.target.value
                        .split(",")
                        .map((s) => s.trim())
                        .filter(Boolean),
                    })
                  }
                  placeholder="abcdef123456"
                />
              </div>
              <div>
                <label className="label">Reality 私钥（留空保存时自动生成）</label>
                <input
                  className="input"
                  value={vlessCfg.realityPrivateKey}
                  onChange={(e) => setVlessCfg({ ...vlessCfg, realityPrivateKey: e.target.value })}
                />
              </div>
              <div>
                <label className="label">Reality 公钥（分享链接用，随私钥自动生成）</label>
                <input
                  className="input"
                  value={vlessCfg.realityPublicKey}
                  onChange={(e) => setVlessCfg({ ...vlessCfg, realityPublicKey: e.target.value })}
                  placeholder="留空则保存时自动生成"
                />
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="label">伪装站点（masquerade / SNI）</label>
                <input
                  className="input"
                  value={hy2Cfg.masquerade}
                  onChange={(e) => setHy2Cfg({ ...hy2Cfg, masquerade: e.target.value })}
                  placeholder="https://www.bing.com"
                />
              </div>
              <div>
                <label className="label">混淆密码（salamander，留空自动生成）</label>
                <input
                  className="input"
                  value={hy2Cfg.obfsPassword}
                  onChange={(e) => setHy2Cfg({ ...hy2Cfg, obfsPassword: e.target.value })}
                />
              </div>
            </div>
          )}

          <label className="flex items-center gap-2 text-sm text-zinc-300">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="size-4 accent-indigo-600"
            />
            启用该入站
          </label>

          {formError && <div className="text-sm text-red-400">{formError}</div>}
          <div className="flex gap-2">
            <button className="btn-primary">{editing ? "保存修改" : "创建入站"}</button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => {
                setShowForm(false);
                resetForm();
              }}
            >
              取消
            </button>
          </div>
        </form>
      )}

      <div className="card overflow-x-auto p-0">
        {/* HYPE-115 M3-3: nodes are edited rarely — table from md up, card list
            below (the action buttons need real tap targets on phones). */}
        <table className="hidden w-full text-sm md:table">
          <thead>
            <tr className="border-b border-zinc-800 text-left text-xs text-zinc-500">
              <th className="px-4 py-3">标签</th>
              <th className="px-4 py-3">协议</th>
              <th className="px-4 py-3">端口</th>
              <th className="px-4 py-3">状态</th>
              <th className="px-4 py-3">下发状态</th>
              <th className="px-4 py-3">用户关联</th>
              <th className="px-4 py-3">操作</th>
            </tr>
          </thead>
          <tbody>
            {inbounds.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-zinc-500">
                  该服务器还没有入站，点击右上角「新建入站」创建
                </td>
              </tr>
            )}
            {inbounds.map((inb) => {
              const linkedUsers = usersByInbound.get(inb.id) ?? [];
              return (
                <tr key={inb.id} className="border-b border-zinc-800/60 last:border-0">
                  <td className="px-4 py-3 font-mono text-zinc-200">{inb.tag}</td>
                  <td className="px-4 py-3">
                    {inb.type === "vless" ? "VLESS+Reality" : "Hysteria2"}
                  </td>
                  <td className="px-4 py-3 font-mono">{inb.listenPort}</td>
                  <td className="px-4 py-3">
                    <span className={inb.enabled ? "badge-green" : "badge-gray"}>
                      {inb.enabled ? "启用" : "停用"}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    {driftedTags.has(inb.tag) ? (
                      <span className="badge-amber" title="凭证在最近一次成功下发后又被修改">
                        待重下发
                      </span>
                    ) : (
                      <span className="badge-gray">已同步</span>
                    )}
                  </td>
                  <td className="max-w-56 truncate px-4 py-3 text-xs text-zinc-400" title={linkedUsers.join(", ")}>
                    {linkedUsers.length === 0 ? "—" : linkedUsers.join("、")}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-2">
                      <button className="btn-ghost" onClick={() => toggle(inb)}>
                        {inb.enabled ? "停用" : "启用"}
                      </button>
                      <button className="btn-ghost" onClick={() => openEdit(inb)}>
                        编辑
                      </button>
                      <button className="btn-danger" onClick={() => remove(inb)}>
                        删除
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>

        {/* mobile card view of the same inbounds */}
        <div className="space-y-3 p-3 md:hidden">
          {inbounds.length === 0 && (
            <div className="py-6 text-center text-sm text-zinc-500">
              该服务器还没有入站，点击右上角「新建入站」创建
            </div>
          )}
          {inbounds.map((inb) => {
            const linkedUsers = usersByInbound.get(inb.id) ?? [];
            return (
              <div key={inb.id} className="rounded-lg border border-zinc-800 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-zinc-200">{inb.tag}</span>
                  <span className="font-mono text-xs text-zinc-500">:{inb.listenPort}</span>
                  <span className={inb.enabled ? "badge-green" : "badge-gray"}>
                    {inb.enabled ? "启用" : "停用"}
                  </span>
                  {driftedTags.has(inb.tag) ? (
                    <span className="badge-amber" title="凭证在最近一次成功下发后又被修改">
                      待重下发
                    </span>
                  ) : (
                    <span className="badge-gray">已同步</span>
                  )}
                  <span className="ml-auto text-xs text-zinc-500">
                    {inb.type === "vless" ? "VLESS+Reality" : "Hysteria2"}
                  </span>
                </div>
                <div className="mt-2 text-xs text-zinc-400">
                  用户关联：{linkedUsers.length === 0 ? "—" : linkedUsers.join("、")}
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button className="btn-ghost" onClick={() => toggle(inb)}>
                    {inb.enabled ? "停用" : "启用"}
                  </button>
                  <button className="btn-ghost" onClick={() => openEdit(inb)}>
                    编辑
                  </button>
                  <button className="btn-danger" onClick={() => remove(inb)}>
                    删除
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="text-xs text-zinc-600">
        用户与节点的关联在「订阅」页的用户区块编辑（勾选节点即授予该入站的凭证）；此处只读展示关联结果。
      </div>
    </div>
  );
}
