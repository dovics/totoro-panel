import { useRef, useState } from "react";
import { api } from "../../api";
import { useConfirm } from "../../components/ui";
import BackupDbCard from "../../components/SettingsBackupDb";

/**
 * 备份恢复 tab: config export/import (from the standalone 备份恢复 page)
 * merged with the SQLite snapshot card that used to live on the settings
 * front page, so all backup/restore entry points sit in one place.
 */
export default function BackupSection() {
  // HYPE-116 M4-2: native confirm() replaced by the shared ConfirmDialog.
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [pendingPayload, setPendingPayload] = useState<unknown>(null);
  const [pendingName, setPendingName] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  const doExport = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const payload = await api.exportBackup();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `totoro-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setMessage({ kind: "ok", text: "备份已导出（包含明文凭证，请妥善保管该文件）" });
    } catch (e) {
      setMessage({ kind: "err", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (f: File) => {
    setMessage(null);
    try {
      const text = await f.text();
      const parsed = JSON.parse(text);
      if (parsed?.version !== 1) {
        setMessage({ kind: "err", text: "不支持的备份文件版本" });
        return;
      }
      setPendingPayload(parsed);
      setPendingName(f.name);
    } catch {
      setMessage({ kind: "err", text: "文件不是有效的 JSON" });
    }
  };

  const doImport = async (mode: "merge" | "replace") => {
    if (!pendingPayload) return;
    if (mode === "replace") {
      const ok = await confirm({
        title: "替换模式导入",
        message: "替换模式将清空当前全部代理配置（服务器/节点/用户/快照），再用备份内容恢复。此操作不可撤销，确定继续？",
        confirmLabel: "清空并恢复",
        tone: "danger",
      });
      if (!ok) return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const r = await api.importBackup({ ...pendingPayload, mode });
      setMessage({
        kind: "ok",
        text: `导入成功（${mode === "replace" ? "替换" : "合并"}模式）${r.revision ? `，已生成快照 r${r.revision}` : ""}。数据已入库，需在「服务器」页应用后才会生效。`,
      });
      setPendingPayload(null);
      setPendingName("");
      if (fileRef.current) fileRef.current.value = "";
    } catch (e) {
      setMessage({ kind: "err", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="card space-y-3">
          <h2 className="text-sm font-medium text-zinc-300">导出备份（配置 JSON）</h2>
          <p className="text-xs text-zinc-500">
            将当前全部服务器、节点、用户（含凭证）导出为 JSON 文件。导出动作会记入审计日志；
            文件内包含<b className="text-amber-400">明文凭证</b>，请加密保管，不要提交到仓库或聊天工具。
          </p>
          <button className="btn-primary" disabled={busy} onClick={doExport}>
            {busy ? "导出中…" : "导出 JSON 备份"}
          </button>
        </div>

        <div className="card space-y-3">
          <h2 className="text-sm font-medium text-zinc-300">导入恢复（配置 JSON）</h2>
          <p className="text-xs text-zinc-500">
            选择之前导出的 JSON 备份。导入内容会先入库（合并或替换），之后需在「服务器」页
            手动「生成并应用配置」才会写回 sing-box —— 保证坏数据不会直接生效。
          </p>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            className="input"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onFile(f);
            }}
          />
          {pendingPayload != null && (
            <div className="rounded-lg bg-zinc-950/70 p-3 text-xs">
              <div className="text-zinc-300">
                待导入：<span className="font-mono">{pendingName}</span>
              </div>
              <div className="mt-1 text-zinc-500">
                {String((pendingPayload as { inbounds?: unknown[] }).inbounds?.length ?? 0)} 个节点 ·{" "}
                {String((pendingPayload as { users?: unknown[] }).users?.length ?? 0)} 个用户 ·{" "}
                {String((pendingPayload as { servers?: unknown[] }).servers?.length ?? 0)} 台服务器
              </div>
              <div className="mt-3 flex gap-2">
                <button className="btn-primary" disabled={busy} onClick={() => doImport("merge")}>
                  合并导入（保留现有，按名称/标签覆盖）
                </button>
                <button className="btn-danger" disabled={busy} onClick={() => doImport("replace")}>
                  替换导入（清空后恢复）
                </button>
              </div>
            </div>
          )}
        </div>

        <BackupDbCard />
      </div>

      {message && (
        <div className={`card text-sm ${message.kind === "ok" ? "text-emerald-400" : "text-red-400"}`}>
          {message.text}
        </div>
      )}
    </div>
  );
}
