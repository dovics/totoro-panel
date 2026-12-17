import { IconCheck, IconCross, IconWarn } from "./icons";

/**
 * HYPE-116 M4-1 — the one TUNNEL_BADGE table + TunnelBadge component.
 * Previously copied in Server.tsx and LiveConnections.tsx with drifting
 * labels; RemoteServer.tsx imported from the dead ServerPage file.
 */

export type TunnelBadgeCfg = Record<string, { cls: string; label: string }>;

/** Header variant prefixes the word 监控 (server page context). */
export const TUNNEL_BADGE: TunnelBadgeCfg = {
  connected: { cls: "badge-green", label: "隧道已连接" },
  connecting: { cls: "badge-amber", label: "隧道连接中" },
  reconnecting: { cls: "badge-amber", label: "隧道重连中" },
  error: { cls: "badge-red", label: "隧道错误" },
};

export const TUNNEL_BADGE_MONITOR: TunnelBadgeCfg = {
  connected: { cls: "badge-green", label: "监控隧道已连接" },
  connecting: { cls: "badge-amber", label: "监控隧道连接中" },
  reconnecting: { cls: "badge-amber", label: "监控隧道重连中" },
  error: { cls: "badge-red", label: "监控隧道错误" },
};

export function TunnelBadge({
  tunnel,
  cfg = TUNNEL_BADGE,
}: {
  tunnel: { status: string; lastError?: string | null } | null | undefined;
  cfg?: TunnelBadgeCfg;
}) {
  if (!tunnel) return <span className="badge-gray">监控未开启</span>;
  const b = cfg[tunnel.status] ?? { cls: "badge-gray", label: tunnel.status };
  return (
    <span className={b.cls} title={tunnel.lastError ?? undefined}>
      {b.label}
    </span>
  );
}

/** Check / cross / warn inline line for status text (HYPE-91: SVG glyphs). */
export function StatusLine({
  kind,
  children,
  className = "",
}: {
  kind: "ok" | "err" | "warn";
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <span className={`inline-flex items-center gap-1 ${className}`}>
      {kind === "ok" ? <IconCheck /> : kind === "err" ? <IconCross /> : <IconWarn />}
      <span>{children}</span>
    </span>
  );
}
