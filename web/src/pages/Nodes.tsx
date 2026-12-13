import { useCallback, useEffect, useState } from "react";
import { api, type Inbound } from "../api";

type Protocol = "vless" | "hysteria2";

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

  const refresh = useCallback(async () => {
    try {
      setInbounds(await api.inbounds("local"));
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
          serverId: "local",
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
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-zinc-800 text-left text-xs text-zinc-500">
              <th className="px-4 py-3">标签</th>
              <th className="px-4 py-3">协议</th>
              <th className="px-4 py-3">端口</th>
              <th className="px-4 py-3">状态</th>
              <th className="px-4 py-3">操作</th>
            </tr>
          </thead>
          <tbody>
            {inbounds.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-zinc-500">
                  还没有入站，点击右上角「新建入站」创建第一个节点
                </td>
              </tr>
            )}
            {inbounds.map((inb) => (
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
