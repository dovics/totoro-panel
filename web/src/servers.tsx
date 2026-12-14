import { useEffect, useState } from "react";
import { api } from "./api";
import type { Server as ApiServer } from "./api";
export type ServerRow = {
  id: string;
  name: string;
  type: "local" | "ssh";
  publicHost: string;
  host?: string | null;
  port?: number | null;
  username?: string | null;
  authMode: "ssh-config" | "password" | "private-key";
  /** True when a stored credential exists (never the plaintext). */
  hasSecret?: boolean;
  /** Masked fingerprint, e.g. "pass …a1b2" or "SHA256:xxxx". */
  secretFingerprint?: string | null;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
  lastTestAt?: string | null;
  lastTestOk?: boolean | null;
  lastTestMessage?: string | null;
};

/**
 * Server list for management pages. The backend already defaults
 * GET /api/servers-config to SSH servers only (HYPE-100); nothing here
 * filters anymore. Pages that need the local instance too (instance
 * pickers, egress chain) call api.servers(true).
 */
export function useServers() {
  const [servers, setServers] = useState<ServerRow[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const refresh = async () => {
    try {
      setServers((await api.servers()) as ServerRow[]);
      setError("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    refresh();
  }, []);

  return { servers, error, loading, refresh, setServers };
}

export function TestBadge({ server }: { server: ServerRow }) {
  if (!server.lastTestAt) return <span className="badge-gray">未测试</span>;
  if (server.lastTestOk) return <span className="badge-green">SSH 正常</span>;
  return <span className="badge-red">SSH 失败</span>;
}
