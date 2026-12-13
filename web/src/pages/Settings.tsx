import { useEffect, useState } from "react";
import { api, type AuditEntry, type DbBackupStatus } from "../api";

export default function SettingsPage({ onChanged }: { onChanged: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [me, setMe] = useState<string | null>(null);
  const [bk, setBk] = useState<DbBackupStatus | null>(null);
  const [bkBusy, setBkBusy] = useState(false);
  const [bkMsg, setBkMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const loadBackups = () => api.dbBackupStatus().then(setBk).catch(() => {});

  useEffect(() => {
    api.me().then((r) => setMe(r.username)).catch(() => {});
    api.audit(50).then(setAudit).catch(() => {});
    loadBackups();
  }, []);

  const runBackup = async () => {
    setBkBusy(true);
    setBkMsg(null);
    try {
      const r = await api.dbBackupRun();
      setBkMsg(
        r.ok
          ? { kind: "ok", text: `快照完成：${(r.file ?? "").split("/").pop()}（${((r.bytes ?? 0) / 1024).toFixed(0)} KB）` }
          : { kind: "err", text: r.error ?? "备份失败" },
      );
      await loadBackups();
    } catch (err) {
      setBkMsg({ kind: "err", text: (err as Error).message });
    } finally {
      setBkBusy(false);
    }
  };

  const downloadBackup = (file: string) => {
    const a = document.createElement("a");
    a.href = `/api/backup/db/${encodeURIComponent(file)}`;
    a.download = file;
    a.click();
  };

  const deleteBackup = async (file: string) => {
    if (!window.confirm(`确定删除快照 ${file}？`)) return;
    try {
      await api.dbBackupDelete(file);
      await loadBackups();
    } catch (err) {
      setBkMsg({ kind: "err", text: (err as Error).message });
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (next !== confirm) {
      setMessage({ kind: "err", text: "两次输入的新密码不一致" });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await api.changePassword(current, next);
      setMessage({ kind: "ok", text: "密码已修改，会话已刷新" });
      setCurrent("");
      setNext("");
      setConfirm("");
    } catch (err) {
      setMessage({ kind: "err", text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold">设置</h1>

      <div className="grid gap-4 lg:grid-cols-2">
        <form className="card space-y-3" onSubmit={submit}>
          <h2 className="text-sm font-medium text-zinc-300">账号安全{me ? ` · ${me}` : ""}</h2>
          <div>
            <label className="label">当前密码</label>
            <input className="input" type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoFocus />
          </div>
          <div>
            <label className="label">新密码（至少 8 位）</label>
            <input className="input" type="password" value={next} onChange={(e) => setNext(e.target.value)} />
          </div>
          <div>
            <label className="label">确认新密码</label>
            <input className="input" type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          </div>
          {message && (
            <div className={`text-sm ${message.kind === "ok" ? "text-emerald-400" : "text-red-400"}`}>
              {message.text}
            </div>
          )}
          <button className="btn-primary" disabled={busy || !current || !next}>
            {busy ? "提交中…" : "修改密码"}
          </button>
          <p className="text-xs text-zinc-600">修改成功后其他已登录会话将被注销。</p>
        </form>

        <div className="card space-y-3">
          <h2 className="text-sm font-medium text-zinc-300">数据库备份</h2>
          <p className="text-xs text-zinc-500">
            SQLite 快照（{bk ? (bk.enabled ? `定时已启用，保留 ${bk.keep} 份` : "定时未启用") : "…"}），存于数据目录 backups/，恢复方法见运维手册。
          </p>
          {bk?.lastResult && (
            <div className="rounded-lg bg-zinc-900/70 p-2 text-xs text-zinc-400">
              上次结果：{bk.lastResult.ok ? "✓ " : "✗ "}
              {bk.lastResult.ok
                ? `${bk.lastResult.file?.split("/").pop()}（${((bk.lastResult.bytes ?? 0) / 1024).toFixed(0)} KB）· ${new Date(bk.lastResult.finishedAt).toLocaleString("zh-CN", { hour12: false })}`
                : bk.lastResult.error}
            </div>
          )}
          {bkMsg && (
            <div className={`text-sm ${bkMsg.kind === "ok" ? "text-emerald-400" : "text-red-400"}`}>{bkMsg.text}</div>
          )}
          <div className="flex gap-2">
            <button className="btn-primary" onClick={runBackup} disabled={bkBusy}>
              {bkBusy ? "备份中…" : "立即备份"}
            </button>
          </div>
          <div className="max-h-40 space-y-1 overflow-y-auto">
            {(bk?.files ?? []).map((f) => (
              <div key={f.file} className="flex items-center justify-between rounded-lg bg-zinc-900/70 px-2 py-1.5 text-xs text-zinc-400">
                <span className="truncate font-mono">{f.file}</span>
                <span className="ml-2 shrink-0 text-zinc-600">{(f.bytes / 1024).toFixed(0)} KB</span>
                <span className="ml-2 flex shrink-0 gap-2">
                  <button className="text-sky-400 hover:underline" onClick={() => downloadBackup(f.file)}>下载</button>
                  <button className="text-red-400 hover:underline" onClick={() => deleteBackup(f.file)}>删除</button>
                </span>
              </div>
            ))}
            {bk && bk.files.length === 0 && <div className="text-xs text-zinc-500">暂无快照。</div>}
          </div>
        </div>

        <div className="card">
          <h2 className="mb-2 text-sm font-medium text-zinc-300">审计日志（最近 50 条）</h2>
          <div className="max-h-96 space-y-1.5 overflow-y-auto pr-1">
            {audit.length === 0 && <div className="text-sm text-zinc-500">暂无记录。</div>}
            {audit.map((a) => (
              <div key={a.id} className="rounded-lg bg-zinc-900/70 p-2 font-mono text-[11px] leading-relaxed text-zinc-400">
                <div className="flex justify-between text-zinc-500">
                  <span>{new Date(a.createdAt).toLocaleString("zh-CN", { hour12: false })}</span>
                  <span>{a.ip ?? ""}</span>
                </div>
                <div>
                  <span className="text-zinc-300">{a.action}</span>
                  {a.panelUsername ? <span> · {a.panelUsername}</span> : null}
                  {a.target ? <span> · {a.target}</span> : null}
                </div>
                {a.detail && <div className="break-all text-zinc-600">{a.detail}</div>}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
