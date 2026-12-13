import type { Inbound, User } from "../db/schema";
import { decrypt } from "../lib/crypto";

/**
 * Client share links per user x inbound:
 *  - vless://uuid@host:port?type=tcp&flow=xtls-rprx-vision&security=reality&...#label
 *  - hysteria2://password@host:port/?sni=...&obfs=salamander&obfs-password=...#label
 */

type VlessConfig = { realityPublicKey?: string; serverName?: string; shortIds?: string[] };
type Hysteria2Config = { masquerade?: string; obfsPassword?: string };

function encodeURIComponentSafe(s: string): string {
  return encodeURIComponent(s);
}

export function vlessShareLink(input: {
  inbound: Inbound;
  user: User;
  host: string;
  uuid: string;
}): string {
  const cfg = (input.inbound.config ?? {}) as VlessConfig;
  const params = new URLSearchParams();
  params.set("type", "tcp");
  params.set("security", "reality");
  params.set("encryption", "none");
  params.set("flow", "xtls-rprx-vision");
  params.set("sni", cfg.serverName || "www.microsoft.com");
  if (cfg.realityPublicKey) params.set("pbk", cfg.realityPublicKey);
  const shortId = cfg.shortIds?.[0] ?? "";
  if (shortId) params.set("sid", shortId);
  params.set("fp", "chrome");
  const frag = encodeURIComponentSafe(`${input.inbound.tag}-${input.user.username}`);
  return `vless://${input.uuid}@${input.host}:${input.inbound.listenPort}?${params.toString()}#${frag}`;
}

export function hysteria2ShareLink(input: {
  inbound: Inbound;
  user: User;
  host: string;
  password: string;
}): string {
  const cfg = (input.inbound.config ?? {}) as Hysteria2Config;
  const params = new URLSearchParams();
  if (cfg.masquerade) params.set("sni", cfg.masquerade);
  if (cfg.obfsPassword) {
    params.set("obfs", "salamander");
    params.set("obfs-password", cfg.obfsPassword);
  }
  const frag = encodeURIComponentSafe(`${input.inbound.tag}-${input.user.username}`);
  return `hysteria2://${input.password}@${input.host}:${input.inbound.listenPort}/?${params.toString()}#${frag}`;
}

export function shareLinkFor(inbound: Inbound, user: User, credentialJson: string, host: string): string {
  if (inbound.type === "vless") {
    const { uuid } = JSON.parse(decrypt(credentialJson)) as { uuid: string };
    return vlessShareLink({ inbound, user, host, uuid });
  }
  if (inbound.type === "hysteria2") {
    const { password } = JSON.parse(decrypt(credentialJson)) as { password: string };
    return hysteria2ShareLink({ inbound, user, host, password });
  }
  throw new Error(`unsupported inbound type ${inbound.type}`);
}
