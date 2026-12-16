import { useEffect, useState } from "react";
import { api } from "../api";
import { useTheme, THEME_LABELS, THEME_OPTIONS } from "../theme";
import { ThemeIcon } from "../components/ThemeIcon";
import { BrandMark } from "../components/icons";
import { Skeleton } from "../components/ui";
import SetupWizard from "./SetupWizard";

export default function LoginPage({ onLogin }: { onLogin: () => void }) {
  const [checking, setChecking] = useState(true);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // HYPE-113: login page carries its own theme entry (pre-auth surface)
  const { choice: themeChoice, resolved: themeResolved, setChoice: setThemeChoice } = useTheme();
  const [themeOpen, setThemeOpen] = useState(false);

  useEffect(() => {
    api
      .status()
      .then((s) => setNeedsSetup(s.needsSetup))
      .catch(() => {})
      .finally(() => setChecking(false));
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.login(username, password);
      onLogin();
    } catch (err) {
      setError((err as Error).message || "登录失败");
    } finally {
      setBusy(false);
    }
  };

  if (checking) {
    return (
      <div className="flex min-h-screen items-center justify-center text-zinc-500">
        {/* HYPE-116 M4-2: skeleton instead of the bare 加载中… line */}
        <Skeleton className="h-6 w-32" />
      </div>
    );
  }

  if (needsSetup) {
    return <SetupWizard onDone={onLogin} />;
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center px-4">
      {/* HYPE-113: pre-auth theme switcher, fixed top-right */}
      <div className="absolute right-4 top-4">
        <button
          type="button"
          onClick={() => setThemeOpen((v) => !v)}
          aria-expanded={themeOpen}
          title={`主题：${THEME_LABELS[themeChoice]}`}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
        >
          <ThemeIcon theme={themeResolved} />
          <span>{THEME_LABELS[themeChoice]}</span>
        </button>
        {themeOpen && (
          <div className="absolute right-0 top-10 z-20 w-32 rounded-lg border border-zinc-800 bg-zinc-900 p-1">
            {THEME_OPTIONS.map((o) => (
              <button
                key={o.key}
                type="button"
                onClick={() => {
                  setThemeChoice(o.key);
                  setThemeOpen(false);
                }}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs ${
                  themeChoice === o.key
                    ? "bg-indigo-600/20 text-indigo-300"
                    : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
                }`}
              >
                <ThemeIcon theme={o.key} />
                <span>{o.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <form onSubmit={submit} className="card w-full max-w-sm space-y-4">
        <div className="flex items-center gap-2.5 text-xl font-semibold">
          {/* HYPE-116 M4-3: inline SVG brand mark (was the 🍥 emoji). */}
          <BrandMark className="h-7 w-7" />
          <span>Totoro Panel</span>
        </div>
        <div>
          <label className="label">用户名</label>
          <input
            className="input"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoFocus
          />
        </div>
        <div>
          <label className="label">密码</label>
          <input
            className="input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        {error && <div className="text-sm text-red-400">{error}</div>}
        <button className="btn-primary w-full justify-center" disabled={busy}>
          {busy ? "中…" : "登录"}
        </button>
      </form>
    </div>
  );
}
