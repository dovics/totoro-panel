import { useEffect, useState } from "react";
import { api, type DbBackupStatus } from "../api";
import { IconCheck, IconCross } from "./icons";
import { useConfirm } from "./ui";

/**
 * SQLite snapshot card (HYPE-116 M4-4): single source — rendered inside the
 * 备份恢复 settings tab only. It used to be mounted on both 账号安全 and
 * 备份恢复 with lifted state duplicated in the Settings page.
 */
export default function BackupDbCard() {
  const [bk, setBk] = useState<DbBackupStatus | null>(null);
  const [bkBusy, setBkBusy] = useState(false);
  const [bkMsg, setBkMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const confirm = useConfirm();

  const loadBackups = () => api.dbBackupStatus().then(setBk).catch(() => {});

  useEffect(() => {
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
    const ok = await confirm({
      title: "删除数据库快照",
      message: `确定删除快照 ${file}？`,
      confirmLabel: "删除",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await api.dbBackupDelete(file);
      await loadBackups();
    } catch (err) {
      setBkMsg({ kind: "err", text: (err as Error).message });
    }
  };

  return (
    <div className="card space-y-3">
      <h2 className="text-sm font-medium text-zinc-300">数据库备份</h2>
      <p className="text-xs text-zinc-500">
        SQLite 快照（{bk ? (bk.enabled ? `定时已启用，保留 ${bk.keep} 份` : "定时未启用") : "…"}），存于数据目录 backups/，恢复方法见运维手册。
      </p>
      {bk?.lastResult && (
        <div className="rounded-lg bg-zinc-900/70 p-2 text-xs text-zinc-400">
          上次结果：
          {bk.lastResult.ok ? (
            <IconCheck className="mr-1 inline h-3 w-3 text-emerald-400" />
          ) : (
            <IconCross className="mr-1 inline h-3 w-3 text-red-400" />
          )}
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
  );
}
