import { useCallback, useEffect, useState } from "react";
import { api, type AuditPage } from "../../api";

const PAGE_SIZE = 20;

function fmtAction(action: string): string {
  const map: Record<string, { label: string; cls: string }> = {
    "auth.login": { label: "登录", cls: "badge-gray" },
    "auth.setup": { label: "初始化", cls: "badge-gray" },
    "auth.password-change": { label: "改密", cls: "badge-gray" },
    "server.create": { label: "建服务器", cls: "badge-amber" },
    "server.update": { label: "改服务器", cls: "badge-amber" },
    "server.delete": { label: "删服务器", cls: "badge-red" },
    "server.ssh-test": { label: "SSH 测试", cls: "badge-gray" },
    "server.start": { label: "启动核心", cls: "badge-green" },
    "server.stop": { label: "停止核心", cls: "badge-red" },
    "inbound.create": { label: "建节点", cls: "badge-green" },
    "inbound.update": { label: "改节点", cls: "badge-amber" },
    "inbound.delete": { label: "删节点", cls: "badge-red" },
    "user.create": { label: "建用户", cls: "badge-green" },
    "user.update": { label: "改用户", cls: "badge-amber" },
    "user.delete": { label: "删用户", cls: "badge-red" },
    "user.rotate-credential": { label: "轮换凭证", cls: "badge-amber" },
    "config.apply": { label: "应用配置", cls: "badge-green" },
    "config.rollback": { label: "回滚", cls: "badge-amber" },
    "config.revision.reveal": { label: "查看明文", cls: "badge-red" },
    "backup.export": { label: "导出备份", cls: "badge-gray" },
    "backup.import": { label: "导入备份", cls: "badge-amber" },
  };
  return action;
}

/** Full audit trail with search (moved from the standalone 审计日志 page). */
export default function AuditSection() {
  const [data, setData] = useState<AuditPage | null>(null);
  const [page, setPage] = useState(1);
  const [action, setAction] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [q, setQ] = useState("");
  const [applied, setApplied] = useState({ action: "", from: "", to: "", q: "" });
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      setError("");
      const res = await api.auditQuery({
        page,
        limit: PAGE_SIZE,
        action: applied.action || undefined,
        from: applied.from ? new Date(applied.from).toISOString() : undefined,
        to: applied.to ? new Date(applied.to).toISOString() : undefined,
        q: applied.q || undefined,
      });
      setData(res);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [page, applied]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setPage(1);
    setApplied({ action, from, to, q });
  };

  const reset = () => {
    setAction("");
    setFrom("");
    setTo("");
    setQ("");
    setPage(1);
    setApplied({ action: "", from: "", to: "", q: "" });
  };

  const totalPages = data ? Math.max(Math.ceil(data.total / PAGE_SIZE), 1) : 1;

  return (
    <div className="space-y-4">
      <form className="card flex flex-wrap items-end gap-3" onSubmit={submit}>
        <div>
          <label className="label">操作类型</label>
          <select className="input w-full sm:w-40" value={action} onChange={(e) => setAction(e.target.value)}>
            <option value="">全部</option>
            <option value="auth.">登录/认证</option>
            <option value="server.">服务器</option>
            <option value="inbound.">节点</option>
            <option value="user.">用户</option>
            <option value="config.">配置应用/回滚</option>
            <option value="backup.">备份导入导出</option>
          </select>
        </div>
        <div>
          <label className="label">开始时间</label>
          <input className="input w-full sm:w-44" type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div>
          <label className="label">结束时间</label>
          <input className="input w-full sm:w-44" type="datetime-local" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        <div className="min-w-48 flex-1">
          <label className="label">关键字（对象/详情/操作者）</label>
          <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="如 inbound:、用户名、端口…" />
        </div>
        <button className="btn-primary" type="submit">查询</button>
        <button className="btn-ghost" type="button" onClick={reset}>重置</button>
      </form>

      {error && <div className="card text-sm text-red-400">{error}</div>}

      <div className="card overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="text-zinc-500">
            <tr className="border-b border-zinc-800">
              <th className="px-2 py-2 font-medium">时间</th>
              <th className="px-2 py-2 font-medium">操作者</th>
              <th className="px-2 py-2 font-medium">类型</th>
              <th className="px-2 py-2 font-medium">对象</th>
              <th className="px-2 py-2 font-medium">详情</th>
              <th className="px-2 py-2 font-medium">来源 IP</th>
            </tr>
          </thead>
          <tbody>
            {(data?.items ?? []).map((a) => (
              <tr key={a.id} className="border-b border-zinc-900 align-top hover:bg-zinc-900/40">
                <td className="whitespace-nowrap px-2 py-2 text-zinc-400">
                  {new Date(a.createdAt).toLocaleString("zh-CN", { hour12: false })}
                </td>
                <td className="px-2 py-2 text-zinc-300">{a.panelUsername ?? <span className="text-zinc-600">匿名</span>}</td>
                <td className="px-2 py-2">
                  <span className="badge badge-gray font-mono">{fmtAction(a.action)}</span>
                </td>
                <td className="px-2 py-2 font-mono text-zinc-400">{a.target ?? "-"}</td>
                <td className="max-w-96 break-all px-2 py-2 text-zinc-400">{a.detail ?? "-"}</td>
                <td className="whitespace-nowrap px-2 py-2 text-zinc-500">{a.ip ?? "-"}</td>
              </tr>
            ))}
            {data && data.items.length === 0 && (
              <tr><td colSpan={6} className="px-2 py-6 text-center text-zinc-500">无匹配记录</td></tr>
            )}
          </tbody>
        </table>

        {data && (
          <div className="mt-3 flex items-center justify-between text-xs text-zinc-500">
            <span>共 {data.total} 条 · 第 {data.page} / {totalPages} 页</span>
            <div className="flex gap-2">
              <button className="btn-ghost" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>上一页</button>
              <button className="btn-ghost" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>下一页</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
