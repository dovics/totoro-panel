import type { Inbound, User, UserInboundRow, Server } from "../db/schema";
import { decrypt } from "../lib/crypto";

/**
 * Renders the sing-box server config from panel DB state.
 *
 * Only enabled inbounds and enabled/unexpired users are included — disabled
 * users disappear from the config entirely, so the core rejects them.
 * Private keys / passwords are decrypted only here, at render time.
 */

type VlessConfig = {
  realityPrivateKey: string;
  realityPublicKey?: string;
  serverName: string;
  shortIds: string[];
};

type Hysteria2Config = {
  masquerade: string;
  obfsPassword: string;
  upMbps?: number;
  downMbps?: number;
  /** PEM server certificate (auto-generated at inbound creation). */
  tlsCert?: string;
  /** PEM server key (auto-generated at inbound creation). */
  tlsKey?: string;
};

export type RenderResult = { json: string; warnings: string[] };

/** credential column stores encrypt(JSON.stringify({uuid?|password?})) */
function parseCredential(credentialJson: unknown): { uuid?: string; password?: string } {
  try {
    return JSON.parse(decrypt(credentialJson as string));
  } catch {
    return {};
  }
}

export function renderConfig(input: {
  server: Server;
  inbounds: Inbound[];
  users: User[];
  userInbound: UserInboundRow[];
  clashApiPort?: number;
  v2rayApiPort?: number | null;
}): RenderResult {
  const warnings: string[] = [];
  const userById = new Map(input.users.map((u) => [u.id, u]));

  const inboundsJson: unknown[] = [];
  const usersTags = new Set<string>();
  const includedTags: string[] = [];

  for (const inb of input.inbounds) {
    if (!inb.enabled) continue;
    const cfg = (inb.config ?? {}) as Partial<VlessConfig & Hysteria2Config>;
    const activeUsers = input.userInbound
      .filter((r) => r.inboundId === inb.id)
      .map((r) => ({ row: r, user: userById.get(r.userId) }))
      .filter(
        (x): x is { row: UserInboundRow; user: User } =>
          !!x.user && x.user.enabled && !isExpired(x.user),
      );

    if (inb.type === "vless") {
      if (!cfg.realityPrivateKey) {
        warnings.push(`入站 ${inb.tag} 缺少 Reality 私钥，已跳过`);
        continue;
      }
      inboundsJson.push({
        type: "vless",
        tag: inb.tag,
        listen: inb.listen,
        listen_port: inb.listenPort,
        users: activeUsers.map((u) => ({
          name: userTag(u.user),
          uuid: parseCredential(u.row.credential).uuid ?? "",
          flow: "xtls-rprx-vision",
        })),
        tls: {
          enabled: true,
          // Allowed client SNI whitelist; must match the share link's sni
          server_name: cfg.serverName || "www.microsoft.com",
          reality: {
            enabled: true,
            handshake: {
              server: cfg.serverName || "www.microsoft.com",
              server_port: 443,
            },
            private_key: cfg.realityPrivateKey,
            short_id: cfg.shortIds?.length ? cfg.shortIds : [""],
          },
        },
      });
    } else if (inb.type === "hysteria2") {
      if (!cfg.tlsCert || !cfg.tlsKey) {
        warnings.push(`入站 ${inb.tag} 缺少 TLS 证书（应在创建时自动生成），已跳过`);
        continue;
      }
      inboundsJson.push({
        type: "hysteria2",
        tag: inb.tag,
        listen: inb.listen,
        listen_port: inb.listenPort,
        users: activeUsers.map((u) => ({
          name: userTag(u.user),
          password: parseCredential(u.row.credential).password ?? "",
        })),
        tls: {
          enabled: true,
          server_name: cfg.masquerade || "www.bing.com",
          certificate: cfg.tlsCert,
          key: cfg.tlsKey,
        },
        obfs: {
          type: "salamander",
          password: cfg.obfsPassword || "",
        },
        masquerade: cfg.masquerade || "https://www.bing.com",
      });
    } else {
      warnings.push(`入站 ${inb.tag} 类型未知（${inb.type}），已跳过`);
      continue;
    }
    includedTags.push(inb.tag);
    for (const u of activeUsers) usersTags.add(userTag(u.user));
  }

  const config = {
    log: { level: input.server.logLevel ?? "info", timestamp: true },
    experimental: {
      clash_api: {
        external_controller: `127.0.0.1:${input.clashApiPort ?? 9090}`,
      },
      // v2ray_api requires a sing-box build with -tags with_v2ray_api;
      // official release binaries ship without it, so only emit when enabled.
      // `stats` is used for per-user/per-inbound traffic accounting.
      ...(input.v2rayApiPort
        ? {
            v2ray_api: {
              listen: `127.0.0.1:${input.v2rayApiPort}`,
              stats: {
                enabled: true,
                users: [...usersTags],
                inbounds: includedTags,
                outbounds: [],
              },
            },
          }
        : {}),
    },
    inbounds: inboundsJson,
    outbounds: [{ type: "direct", tag: "direct" }],
  };
  return { json: JSON.stringify(config, null, 2), warnings };
}

export function isExpired(user: User): boolean {
  return !!user.expiresAt && user.expiresAt <= new Date().toISOString();
}

/** Stable per-user identifier used as sing-box user name and stats key. */
export function userTag(user: User): string {
  return `u_${user.id.replace(/-/g, "").slice(0, 12)}`;
}
