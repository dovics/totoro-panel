import { useState } from "react";
import { api } from "../api";

/**
 * Full-screen guided first-run setup (HYPE-116 M4-1): moved out of
 * pages/Servers.tsx — Login.tsx was the only importer, and a login-surface
 * component living in the servers page was backwards.
 */
export default function SetupWizard({ onDone }: { onDone: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== confirm) {
      setError("两次输入的密码不一致");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.setup(username, password);
      onDone();
    } catch (err) {
      setError((err as Error).message || "初始化失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <form onSubmit={submit} className="card w-full max-w-md space-y-4">
        <div>
          <h1 className="text-base font-medium text-zinc-200">首次使用，创建管理员账号</h1>
          <p className="mt-1 text-sm text-zinc-500">
            该账号将用于登录面板。密码至少 8 位。
          </p>
        </div>
        <div>
          <label className="label">用户名</label>
          <input
            className="input"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="3-32 位字母数字或 _.-"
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
            placeholder="至少 8 位"
          />
        </div>
        <div>
          <label className="label">确认密码</label>
          <input
            className="input"
            type="password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </div>
        {error && <div className="text-sm text-red-400">{error}</div>}
        <button className="btn-primary w-full justify-center" disabled={busy}>
          {busy ? "创建中…" : "创建并进入面板"}
        </button>
      </form>
    </div>
  );
}
