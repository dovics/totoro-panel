import { useEffect, useState } from "react";
import { api } from "../api";
import { SetupWizard } from "./Servers";

export default function LoginPage({ onLogin }: { onLogin: () => void }) {
  const [checking, setChecking] = useState(true);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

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
    return <div className="flex min-h-screen items-center justify-center text-zinc-500">加载中…</div>;
  }

  if (needsSetup) {
    return <SetupWizard onDone={onLogin} />;
  }

  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <form onSubmit={submit} className="card w-full max-w-sm space-y-4">
        <div className="flex items-center gap-2 text-xl font-semibold">
          <span>🍥</span>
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
