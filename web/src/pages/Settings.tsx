import { useEffect, useState } from "react";
import { api } from "../api";
import { useTheme, THEME_LABELS, THEME_OPTIONS } from "../theme";
import { ThemeIcon } from "../components/ThemeIcon";
import { useConfirm } from "../components/ui";
import RevisionsSection from "./settings/Revisions";
import AuditSection from "./settings/Audit";
import BackupSection from "./settings/Backup";
import LogsSection from "./settings/Logs";

export type SettingsTab = "account" | "revisions" | "audit" | "backup" | "logs";

export const SETTINGS_TABS: { key: SettingsTab; label: string }[] = [
  { key: "account", label: "账号安全" },
  { key: "revisions", label: "配置快照" },
  { key: "audit", label: "审计日志" },
  { key: "backup", label: "备份恢复" },
  { key: "logs", label: "日志" },
];

/**
 * Map a legacy top-level hash (e.g. `#/revisions`) onto the matching
 * settings tab, so pre-merge bookmarks/links keep working.
 */
export function settingsTabFromHash(hash: string): SettingsTab | null {
  switch (hash) {
    case "settings/revisions":
    case "revisions":
      return "revisions";
    case "settings/audit":
    case "audit":
      return "audit";
    case "settings/backup":
    case "backup":
      return "backup";
    case "settings/logs":
    case "logs":
      return "logs";
    default:
      return null;
  }
}

export default function SettingsPage({
  onChanged,
  tab,
  servers,
}: {
  onChanged: () => void;
  tab: SettingsTab;
  servers: { id: string; name: string; type: string }[];
}) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirmPwd, setConfirmPwd] = useState("");
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [me, setMe] = useState<string | null>(null);
  // HYPE-116 M4-2: native window.confirm replaced by the shared ConfirmDialog.
  const confirm = useConfirm();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (next !== confirmPwd) {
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
      setConfirmPwd("");
      onChanged();
    } catch (err) {
      setMessage({ kind: "err", text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold">设置</h1>

      {/* section tabs: account + the four ops features merged in from the sidebar */}
      <div className="flex flex-wrap gap-1 border-b border-zinc-800 pb-px">
        {SETTINGS_TABS.map((t) => (
          <a
            key={t.key}
            href={`#/settings/${t.key}`}
            className={`inline-flex min-h-10 items-center rounded-t-lg border-b-2 px-4 text-sm ${
              tab === t.key
                ? "border-indigo-500 bg-zinc-900/60 text-indigo-300"
                : "border-transparent text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
            }`}
          >
            {t.label}
          </a>
        ))}
      </div>

      {tab === "account" && (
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
              <input className="input" type="password" value={confirmPwd} onChange={(e) => setConfirmPwd(e.target.value)} />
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

          {/* HYPE-113: 外观 — 亮 / 暗 / 跟随系统，与登录页切换器共享同一存储 */}
          <AppearanceCard />
        </div>
      )}

      {tab === "revisions" && <RevisionsSection />}
      {tab === "audit" && <AuditSection />}
      {/* HYPE-116 M4-4: the DB backup card renders only inside 备份恢复 —
          it used to be mounted in both 账号安全 and 备份恢复. */}
      {tab === "backup" && <BackupSection />}
      {tab === "logs" && <LogsSection servers={servers} />}
    </div>
  );
}

/** HYPE-113: theme preference card (亮 / 暗 / 跟随系统) inside 账号安全. */
function AppearanceCard() {
  const { choice, resolved, setChoice } = useTheme();

  return (
    <div className="card space-y-3">
      <h2 className="text-sm font-medium text-zinc-300">外观</h2>
      <p className="text-xs text-zinc-500">
        界面主题。跟随系统时自动响应操作系统的亮暗设置；偏好保存在本浏览器，不随账号同步。
      </p>
      <div className="flex flex-wrap gap-2">
        {THEME_OPTIONS.map((o) => (
          <button
            key={o.key}
            type="button"
            onClick={() => setChoice(o.key)}
            aria-pressed={choice === o.key}
            className={`inline-flex min-h-10 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors ${
              choice === o.key
                ? "border-indigo-500 bg-indigo-600/20 text-indigo-300"
                : "border-zinc-700 text-zinc-300 hover:bg-zinc-800"
            }`}
          >
            <ThemeIcon theme={o.key} />
            <span>{o.label}</span>
          </button>
        ))}
      </div>
      <p className="text-xs text-zinc-600">
        当前生效：{THEME_LABELS[choice]}
        {choice === "system" ? `（${resolved === "light" ? "亮色" : "暗色"}）` : ""}
      </p>
    </div>
  );
}
