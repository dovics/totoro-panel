import { useCallback, useEffect, useState } from "react";
import { api, type ConfigRevisionDetail, type ConfigRevisionMeta, type ConfigDiffResult } from "../../api";
import { useConfirm } from "../../components/ui";

const SERVER_ID = "local";

function kindBadge(kind: string): { label: string; cls: string } {
  if (kind === "rollback") return { label: "回滚", cls: "badge-amber" };
  if (kind === "import") return { label: "导入", cls: "badge-gray" };
  return { label: "应用", cls: "badge-green" };
}

export default function RevisionsSection() {
  // HYPE-116 M4-2: native confirm() replaced by the shared ConfirmDialog.
  const confirm = useConfirm();
  const [revisions, setRevisions] = useState<ConfigRevisionMeta[]>([]);
  const [error, setError] = useState("");
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<ConfigRevisionDetail | null>(null);
  const [detailRevealed, setDetailRevealed] = useState(false);
  const [diffSel, setDiffSel] = useState<{ before: number | null; after: number | null }>({ before: null, after: null });
  const [diff, setDiff] = useState<ConfigDiffResult | null>(null);

  const refresh = useCallback(async () => {
    try {
      setRevisions(await api.revisions(SERVER_ID));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const openDetail = async (rev: number) => {
    setBusy(true);
    try {
      const d = await api.revision(SERVER_ID, rev);
      setDetail(d);
      setDiff(null);
    } catch (e) {
      setMessage({ kind: "err", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const reveal = async () => {
    if (!detail) return;
    const ok = await confirm({
      title: "查看配置明文",
      message: "查看明文将显示快照中的全部密钥/凭证，且该操作会记入审计日志。继续？",
      confirmLabel: "查看明文",
      tone: "danger",
    });
    if (!ok) return;
    setBusy(true);
    try {
      const r = await api.revisionReveal(SERVER_ID, detail.rev);
      setDetail({ ...detail, json: r.json });
      setDetailRevealed(true);
    } catch (e) {
      setMessage({ kind: "err", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const doRollback = async (rev: number) => {
    const ok = await confirm({
      title: `回滚到版本 r${rev}`,
      message: "当前配置会先自动快照，恢复的配置将经 check 校验后应用并重启 sing-box。",
      confirmLabel: "回滚",
      tone: "danger",
    });
    if (!ok) return;
    setBusy(true);
    setMessage(null);
    try {
      const r = await api.rollback(SERVER_ID, rev);
      setMessage({ kind: "ok", text: `已回滚到 r${rev} 并生效${r.warnings.length ? "（警告：" + r.warnings.join("；") + "）" : ""}` });
      setDetail(null);
      setDetailRevealed(false);
      await refresh();
    } catch (e) {
      setMessage({ kind: "err", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const doDiff = async () => {
    if (diffSel.before === null || diffSel.after === null) return;
    setBusy(true);
    try {
      setDiff(await api.revisionDiff(SERVER_ID, diffSel.before, diffSel.after));
    } catch (e) {
      setMessage({ kind: "err", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  if (error) return <div className="card text-sm text-red-400">{error}</div>;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium text-zinc-300">配置快照与回滚（本机 sing-box）</h2>
        <span className="text-xs text-zinc-500">
          每次「应用 / 回滚 / 导入」前自动保存版本；回滚 = 恢复快照 → check → 应用，历史不会被改写
        </span>
      </div>

      {message && (
        <div className={`card text-sm ${message.kind === "ok" ? "text-emerald-400" : "text-red-400"}`}>{message.text}</div>
      )}

      <div className="card overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="text-zinc-500">
            <tr className="border-b border-zinc-800">
              <th className="w-14 px-2 py-2 font-medium">版本</th>
              <th className="w-16 px-2 py-2 font-medium">类型</th>
              <th className="px-2 py-2 font-medium">摘要</th>
              <th className="w-24 px-2 py-2 font-medium">操作者</th>
              <th className="w-44 px-2 py-2 font-medium">时间</th>
              <th className="w-56 px-2 py-2 font-medium">操作</th>
            </tr>
          </thead>
          <tbody>
            {revisions.map((r) => {
              const kb = kindBadge(r.kind);
              const canDiffFrom = diffSel.before !== null && diffSel.before !== r.rev;
              return (
                <tr key={r.rev} className="border-b border-zinc-900 hover:bg-zinc-900/40">
                  <td className="px-2 py-2 font-mono text-zinc-300">r{r.rev}</td>
                  <td className="px-2 py-2"><span className={`badge ${kb.cls}`}>{kb.label}</span></td>
                  <td className="px-2 py-2 text-zinc-400">{r.summary ?? "-"}</td>
                  <td className="px-2 py-2 text-zinc-500">{r.panelUsername ?? "-"}</td>
                  <td className="whitespace-nowrap px-2 py-2 text-zinc-500">
                    {new Date(r.createdAt).toLocaleString("zh-CN", { hour12: false })}
                  </td>
                  <td className="px-2 py-2">
                    <div className="flex gap-1.5">
                      <button className="btn-ghost !px-2 !py-0.5 text-xs" disabled={busy} onClick={() => openDetail(r.rev)}>
                        查看
                      </button>
                      {diffSel.before !== null && diffSel.before !== r.rev && (
                        <button
                          className="btn-ghost !px-2 !py-0.5 text-xs"
                          disabled={busy}
                          onClick={() => setDiffSel((s) => ({ ...s, after: r.rev }))}
                        >
                          作为 {diffSel.before === null ? "" : `r${diffSel.before} → `}diff 对比
                        </button>
                      )}
                      <button
                        className="btn-ghost !px-2 !py-0.5 text-xs"
                        disabled={busy}
                        onClick={() => setDiffSel((s) => ({ ...s, before: r.rev, after: null }))}
                      >
                        设为起点
                      </button>
                      <button className="btn-ghost !px-2 !py-0.5 text-xs text-amber-400" disabled={busy} onClick={() => doRollback(r.rev)}>
                        回滚到此版
                      </button>
                      {canDiffFrom && diffSel.after === r.rev && null}
                    </div>
                  </td>
                </tr>
              );
            })}
            {revisions.length === 0 && (
              <tr><td colSpan={6} className="px-2 py-6 text-center text-zinc-500">
                还没有快照 —— 首次「生成并应用配置」后这里会出现 r1。
              </td></tr>
            )}
          </tbody>
        </table>
        {revisions.length > 0 && (
          <div className="mt-3 flex items-center gap-2 text-xs">
            <span className="text-zinc-500">
              diff 选择：{diffSel.before ? `r${diffSel.before}` : "—"} → {diffSel.after ? `r${diffSel.after}` : "—"}
            </span>
            <button className="btn-primary !px-3 !py-1 text-xs" disabled={busy || diffSel.before === null || diffSel.after === null} onClick={doDiff}>
              查看差异
            </button>
            <button className="btn-ghost !px-3 !py-1 text-xs" onClick={() => { setDiffSel({ before: null, after: null }); setDiff(null); }}>
              清除
            </button>
          </div>
        )}
      </div>

      {diff && (
        <div className="card">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-medium text-zinc-300">
              版本差异 r{diff.before} → r{diff.after}（敏感字段已脱敏）
            </h3>
            <button className="btn-ghost" onClick={() => setDiff(null)}>关闭</button>
          </div>
          {diff.lines.length === 0 ? (
            <div className="text-sm text-zinc-500">两个版本完全一致。</div>
          ) : (
            <div className="mb-3 space-y-1">
              {diff.lines.map((l, i) => (
                <div key={i} className="flex gap-2 rounded bg-zinc-950/60 px-2 py-1 font-mono text-[11px]">
                  <span className={l.kind === "changed" ? "text-amber-400" : l.kind === "added" ? "text-emerald-400" : "text-red-400"}>
                    {l.kind === "changed" ? "~" : l.kind === "added" ? "+" : "-"}
                  </span>
                  <span className="min-w-48 text-zinc-400">{l.path}</span>
                  {l.before !== undefined && <span className="text-red-300/80 line-through">{l.before}</span>}
                  {l.after !== undefined && <span className="text-emerald-300/90">{l.before !== undefined ? "→ " : ""}{l.after}</span>}
                </div>
              ))}
            </div>
          )}
          <details>
            <summary className="cursor-pointer text-xs text-zinc-500">原始文本 diff</summary>
            <pre className="mt-2 max-h-96 overflow-auto rounded-lg bg-zinc-950 p-3 text-xs leading-relaxed text-zinc-400">{diff.unified}</pre>
          </details>
        </div>
      )}

      {detail && (
        <div className="card">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-medium text-zinc-300">
              版本 r{detail.rev} · {kindBadge(detail.kind).label} · {detail.summary}
              <span className="ml-2 text-xs text-zinc-500">
                {new Date(detail.createdAt).toLocaleString("zh-CN", { hour12: false })}
                {detail.panelUsername ? ` · ${detail.panelUsername}` : ""}
              </span>
            </h3>
            <div className="flex gap-2">
              {!detailRevealed && (
                <button className="btn-ghost" disabled={busy} onClick={reveal}>显示明文（记审计）</button>
              )}
              <button className="btn-ghost" onClick={() => { setDetail(null); setDetailRevealed(false); }}>关闭</button>
            </div>
          </div>
          {!detailRevealed && (
            <p className="mb-2 rounded-lg bg-amber-950/30 p-2 text-xs text-amber-300">
              下方为脱敏视图（private_key / uuid / password 显示为 ***）。
            </p>
          )}
          <pre className="max-h-96 overflow-auto rounded-lg bg-zinc-950 p-3 text-xs leading-relaxed text-zinc-300">
            {JSON.stringify(detail.json, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}
