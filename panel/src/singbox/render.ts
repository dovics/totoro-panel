import type { Inbound, User, UserInboundRow, Server } from "../db/schema";
import { decrypt } from "../lib/crypto";
import type { LocalEgressConfig } from "../lib/egress";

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

/**
 * Client-side chain outbound for one (inbound, credential) pair (HYPE-96).
 * VLESS+Reality carries server_name/public_key/short_id + uTLS chrome;
 * Hysteria2 carries password/obfs + insecure TLS. Shape mirrors the
 * subscription renderer's singboxOutboundBlock (sub/formats.ts) so both
 * paths stay consistent.
 */
export function chainOutbound(input: {
  inbound: Inbound;
  credential: { uuid?: string; password?: string };
  host: string;
  tag: string;
}): Record<string, unknown> | null {
  const { inbound: inb, credential, host, tag } = input;
  const cfg = (inb.config ?? {}) as Partial<{
    realityPublicKey?: string;
    serverName?: string;
    shortIds?: string[];
    masquerade?: string;
    obfsPassword?: string;
  }>;
  if (inb.type === "vless") {
    if (!credential.uuid) return null;
    return {
      type: "vless",
      tag,
      server: host,
      server_port: inb.listenPort,
      uuid: credential.uuid,
      flow: "xtls-rprx-vision",
      tls: {
        enabled: true,
        server_name: cfg.serverName || "www.microsoft.com",
        utls: { enabled: true, fingerprint: "chrome" },
        reality: {
          enabled: true,
          public_key: cfg.realityPublicKey ?? "",
          short_id: cfg.shortIds?.[0] ?? "",
        },
      },
    };
  }
  if (inb.type === "hysteria2") {
    if (!credential.password) return null;
    return {
      type: "hysteria2",
      tag,
      server: host,
      server_port: inb.listenPort,
      password: credential.password,
      ...(cfg.obfsPassword ? { obfs: { type: "salamander", password: cfg.obfsPassword } } : {}),
      tls: {
        enabled: true,
        insecure: true,
        ...(cfg.masquerade ? { server_name: cfg.masquerade } : {}),
      },
    };
  }
  return null;
}

export function renderConfig(input: {
  server: Server;
  inbounds: Inbound[];
  users: User[];
  userInbound: UserInboundRow[];
  clashApiPort?: number;
  v2rayApiPort?: number | null;
  /** Local mixed egress (HYPE-96); undefined = feature off, output unchanged. */
  egress?: LocalEgressConfig;
  /** Resolved chain outbound: built by applyLocal from the DB when egress.chainServerId is set. */
  egressChainOutbound?: Record<string, unknown> | null;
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

  const config: {
    log: { level: string; timestamp: boolean };
    experimental: Record<string, unknown>;
    inbounds: unknown[];
    outbounds: unknown[];
    route?: { rules: Array<Record<string, unknown>> };
  } = {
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

  // Local mixed egress (HYPE-96). When enabled, an extra mixed inbound is
  // appended and its traffic is routed through the EGRESS selector
  // (chain -> remote node, fallback direct). Server inbounds keep their
  // direct semantics — the route rule is scoped to the egress inbound tag.
  if (input.egress?.enabled) {
    const egress = input.egress;
    const mixedUsers =
      egress.auth.username || egress.auth.password
        ? [
            {
              username: egress.auth.username || "proxy",
              password: egress.auth.password,
            },
          ]
        : undefined;
    config.inbounds = [
      ...config.inbounds,
      {
        type: "mixed",
        tag: "egress-mixed",
        listen: egress.listenHost || "127.0.0.1",
        listen_port: egress.port,
        ...(mixedUsers ? { users: mixedUsers } : {}),
      },
    ];
    const chainOut = input.egressChainOutbound ?? null;
    const chainTag = typeof chainOut?.tag === "string" ? chainOut.tag : null;
    if (!chainOut || !chainTag) {
      warnings.push(
        "本机代理未配置可用的链路目标，已降级为 direct（检查链路服务器/节点是否可用）",
      );
      config.outbounds = [
        { type: "selector", tag: "EGRESS", outbounds: ["direct"], default: "direct" },
        ...config.outbounds,
      ];
    } else {
      config.outbounds = [
        { type: "selector", tag: "EGRESS", outbounds: [chainTag, "direct"], default: chainTag },
        chainOut,
        ...config.outbounds,
      ];
    }
    config.route = ({
      rules: [{ inbound: ["egress-mixed"], outbound: "EGRESS" }],
      // HYPE-105: fill metadata.processPath on /connections so the panel's
      // realtime insight view can label local traffic with the client
      // process name. Loopback-only lookup, negligible overhead.
      find_process: true,
    } as NonNullable<typeof config.route>);
  }
  return { json: JSON.stringify(config, null, 2), warnings };
}

export function isExpired(user: User): boolean {
  return !!user.expiresAt && user.expiresAt <= new Date().toISOString();
}

/** Stable per-user identifier used as sing-box user name and stats key. */
export function userTag(user: User): string {
  return `u_${user.id.replace(/-/g, "").slice(0, 12)}`;
}
