import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type Inbound, type Server } from "../api";

type Protocol = "vless" | "hysteria2";

/** Loopback addresses that can never work in a client subscription. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** A server instance whose outbound address is unusable for clients. */
function isLoopbackPublicHost(s: Server | undefined): boolean {
  if (!s) return false;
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

export default function NodesPage() {
  const [inbounds, setInbounds] = useState<Inbound[]>([]);
  const [servers, setServers] = useState<Server[]>([]);
  // "" = show every instance; otherwise filter by serverId
  const [serverFilter, setServerFilter] = useState<string>("");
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
  // selected target instance for NEW inbounds (edit keeps its own serverId)
  const [serverId, setServerId] = useState<string>("");

  const serverById = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers]);
  const visibleInbounds = useMemo(
    () => (serverFilter ? inbounds.filter((i) => i.serverId === serverFilter) : inbounds),
    [inbounds, serverFilter],
  );

  const refresh = useCallback(async () => {
    try {
      // fetch all instances and all inbounds; filter client-side
      const [srvs, inbs] = await Promise.all([api.servers(), api.inbounds("")]);
      setServers(srvs);
      setInbounds(inbounds);
      // default the create-form target to the first SSH instance (a real
      // remote exit), falling back to whatever exists
      setServerId((prev) => {
        if (prev && srvs.some((s) => s.id === prev)) return prev;
        return srvs.find((s) => s.type === "ssh")?.id ?? srvs[0]?.id ?? "";
      });
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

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
    setServerId((prev) => {
      if (prev && servers.some((s) => s.id === prev)) return prev;
      return servers.find((s) => s.type === "ssh")?.id ?? servers[0]?.id ?? "";
    });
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
    if (!editing && !serverId) return setFormError("请选择所属服务器实例");
    try {
      if (editing) {
        await api.updateInbound(editing.id, { tag, listenPort: portNum, enabled, config });
      } else {
        await api.createInbound({
          serverId,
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
    if (!confirm(`确认删除入站 ${inb.tag}？其上的用户凭证将一并删除。`)) return;
    await api.deleteInbound(inb.id);
    refresh();
  };

  const genRealityKey = async () => {
    // 交给后端在保存时生成？——M2a-2 里直接调 generate API；这里先留空由用户手填或后端自动补
    setFormError("提示：留空私钥并保存，系统将自动生成 Reality 密钥对");
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">节点（入站）</h2>
        <button
          className="btn-primary"
          onClick={() => {
            resetForm();
            setShowForm(!showForm);
          }}
        >
          {showForm ? "取消" : "＋ 新建入站"}
        </button>
      </div>

      {error && <div className="card text-sm text-red-400">{error}</div>}

      {showForm && (
        <form onSubmit={submit} className="card space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
            <div>
              <label className="label">所属实例</label>
              <select
                className="input"
                value={serverId}
                onChange={(e) => setServerId(e.target.value)}
                disabled={!!editing}
              >
                {servers.length === 0 && <option value="">（无可用实例）</option>}
                {servers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                    {isLoopbackPublicHost(s) ? "（出口 127.0.0.1，客户端不可用）" : ""}
                  </option>
                ))}
              </select>
              {serverId && !editing && (() => {
                const s = servers.find((x) => x.id === serverId);
                if (!s) return null;
                if (isLoopbackPublicHost(s)) {
                  return (
                    <p className="mt-1 text-xs text-red-400">
                      该实例出口地址为 127.0.0.1，订阅里的节点将无法连接；请先在「服务器」页把「客户端出口地址」改为真实公网 IP。
                    </p>
                  );
                }
                return <p className="mt-1 text-xs text-zinc-500">节点将挂在 {s.name}（出口 {s.publicHost}）</p>;
              })()}
            </div>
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
                <div className="flex gap-2">
                  <input
                    className="input"
                    value={vlessCfg.realityPrivateKey}
                    onChange={(e) => setVlessCfg({ ...vlessCfg, realityPrivateKey: e.target.value })}
                  />
                  <button type="button" className="btn-ghost shrink-0" onClick={genRealityKey}>
                    生成
                  </button>
                </div>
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
        <div className="flex items-center gap-2 border-b border-zinc-800 px-4 py-3">
          <span className="text-xs text-zinc-500">实例筛选</span>
          <select
            className="input w-auto py-1 text-xs"
            value={serverFilter}
            onChange={(e) => setServerFilter(e.target.value)}
          >
            <option value="">全部实例</option>
            {servers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          {serverId && !editing && isLoopbackPublicHost(serverById.get(serverId)) && (
            <span className="ml-auto text-xs text-amber-400">
              提示：所选实例出口为 127.0.0.1，其名下节点在客户端侧不可用
            </span>
          )}
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-zinc-800 text-left text-xs text-zinc-500">
              <th className="px-4 py-3">标签</th>
              <th className="px-4 py-3">实例</th>
              <th className="px-4 py-3">协议</th>
              <th className="px-4 py-3">端口</th>
              <th className="px-4 py-3">状态</th>
              <th className="px-4 py-3">操作</th>
            </tr>
          </thead>
          <tbody>
            {visibleInbounds.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-zinc-500">
                  {serverFilter ? "该实例下还没有入站，点击右上角「新建入站」创建" : "还没有入站，点击右上角「新建入站」创建第一个节点"}
                </td>
              </tr>
            )}
            {visibleInbounds.map((inb) => (
              <tr key={inb.id} className="border-b border-zinc-800/60 last:border-0">
                <td className="px-4 py-3 font-mono text-zinc-200">
                  {inb.tag}
                  {isLoopbackPublicHost(serverById.get(inb.serverId)) && (
                    <span className="ml-2 text-xs text-amber-400" title="所属实例出口为 127.0.0.1，客户端无法连接">
                      ⚠ 127.0.0.1
                    </span>
                  )}
                </td>
                <td className="px-4 py-3 text-zinc-400">
                  {serverById.get(inb.serverId)?.name ?? inb.serverId}
                </td>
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
                  <div className="flex gap-2">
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
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
