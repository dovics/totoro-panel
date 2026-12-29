import type { Inbound } from "../db/schema";
import {
  type ResolvedProfile,
  type SubRouteRule,
  effectiveRulesForProfile,
  clashMatchOf,
  singboxMatchOf,
  resolveProfile,
} from "./profile";

/**
 * Subscription output formats (stage 8, HYPE-89).
 *
 * One subscription endpoint, three formats chosen by ?target=:
 *  - clash    → Clash Meta / Mihomo YAML (proxies + proxy-groups)
 *  - singbox  → sing-box client JSON (outbounds + route)
 *  - v2ray    → base64(v2ray share URIs) for v2rayNG & friends
 *
 * The payload always reflects the user's *currently usable* state:
 * enabled inbounds they are a member of, while the user itself is
 * enabled and not expired. A disabled/expired user yields an empty
 * node list so clients stop proxying.
 */

export const SUB_FORMATS = ["clash", "singbox", "v2ray"] as const;
export type SubFormat = (typeof SUB_FORMATS)[number];

export function parseFormat(raw: string | undefined): SubFormat {
  const v = (raw ?? "clash").toLowerCase();
  return (SUB_FORMATS as readonly string[]).includes(v) ? (v as SubFormat) : "clash";
}

type VlessConfig = {
  realityPrivateKey?: string;
  realityPublicKey?: string;
  serverName?: string;
  shortIds?: string[];
};
type Hysteria2Config = {
  masquerade?: string;
  obfsPassword?: string;
  upMbps?: number;
  downMbps?: number;
};
type Credential = { uuid?: string; password?: string };

export type SubNodeInput = {
  inbound: Inbound;
  /** decrypted credential for this user x inbound */
  credential: Credential;
  host: string;
  /** owner username (subscription's user) — used for node naming */
  username: string;
};

export type UserInfo = {
  username: string;
  /** upload+download used in the current quota period */
  usedBytes: number;
  quotaBytes: number;
  expiresAt: string | null;
};

export type SubPayload = {
  nodes: SubNodeInput[];
  user: UserInfo;
};

/**
 * Route profile attached to a render call. `undefined` (legacy callers,
 * unit tests) falls back to the built-in default template that mirrors
 * the original hard-coded rules.
 */
export type SubRouteOptions = {
  profile?: ResolvedProfile | null;
};

/**
 * Resolve the public base origin (scheme + host) for subscription links.
 *
 * Precedence (HYPE-114):
 *   1. TOTORO_PUBLIC_URL — wins outright, and its protocol is preserved
 *      verbatim (`https://sub.example.com` produces https links). A value
 *      without a scheme keeps the legacy default and gets `http://`.
 *   2. X-Forwarded-Proto of the incoming request — behind a TLS-terminating
 *      reverse proxy (nginx/caddy/tailscale serve) the panel itself still
 *      speaks plain HTTP, but subscription clients must reach the same
 *      endpoint the way the proxy exposes it, so an `https` value yields
 *      `https://` links. Anything else (missing / http) stays `http://`.
 *   3. The incoming request's Host header, then localhost.
 */
export function subBaseOrigin(headerHost: string | undefined, forwardedProto?: string | null): string {
  const configured = process.env.TOTORO_PUBLIC_URL?.trim();
  if (configured) {
    const withProto = /^[a-z][a-z0-9+.\-]*:\/\//i.test(configured) ? configured : `http://${configured}`;
    return withProto.replace(/\/+$/, "");
  }
  const proto = forwardedProto?.split(",")[0]?.trim().toLowerCase() === "https" ? "https" : "http";
  return `${proto}://${headerHost || "127.0.0.1:5800"}`;
}

// ---------- traffic / expiry headers ---------------------------------------

/**
 * Subscription userinfo header values. total=0 means unlimited — Clash
 * clients then hide the quota bar instead of showing "0 B used".
 */
export function subUserInfo(user: UserInfo): Record<string, number> {
  const upload = Math.max(0, Math.floor(user.usedBytes / 2));
  return {
    upload,
    download: Math.max(0, user.usedBytes - upload),
    total: user.quotaBytes,
    expire: user.expiresAt ? Math.floor(new Date(user.expiresAt).getTime() / 1000) : 0,
  };
}

export function userInfoHeaderValue(user: UserInfo): string {
  const info = subUserInfo(user);
  return `upload=${info.upload}&download=${info.download}&total=${info.total}&expire=${info.expire}`;
}

// ---------- node naming ------------------------------------------------------

/**
 * Stable, human-readable node name: "<inbound tag>-<username>".
 * Inbound tags are only unique per server, so a user linked to same-tagged
 * inbounds on two servers would produce identical names and — in sing-box
 * clients — a fatal "duplicate outbound tag" error. Use {@link nodeNameUnique}
 * with the caller's dedup set when rendering a list of nodes.
 */
function nodeName(inb: Inbound, username: string): string {
  return `${inb.tag}-${username}`;
}

/**
 * Duplicate-safe variant of {@link nodeName}: if the name is already in
 * `taken`, a numeric suffix (-2, -3…) is appended until unique; the
 * chosen name is added to the set.
 */
export function nodeNameUnique(inb: Inbound, username: string, taken: Set<string>): string {
  const base = nodeName(inb, username);
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  const name = `${base}-${n}`;
  taken.add(name);
  return name;
}

// ---------- v2ray share URIs --------------------------------------------------

/** vless:// / hysteria2:// URI, same syntax as the per-inbound share links. */
export function v2rayUri(node: SubNodeInput, taken?: Set<string>): string | null {
  const { inbound: inb, credential, host, username } = node;
  const frag = encodeURIComponent(taken ? nodeNameUnique(inb, username, taken) : nodeName(inb, username));
  if (inb.type === "vless") {
    if (!credential.uuid) return null;
    const cfg = (inb.config ?? {}) as VlessConfig;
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
    return `vless://${credential.uuid}@${host}:${inb.listenPort}?${params.toString()}#${frag}`;
  }
  if (inb.type === "hysteria2") {
    if (!credential.password) return null;
    const cfg = (inb.config ?? {}) as Hysteria2Config;
    const params = new URLSearchParams();
    // self-signed cert by default; clients default to insecure=1
    params.set("insecure", "1");
    if (cfg.masquerade) params.set("sni", cfg.masquerade);
    if (cfg.obfsPassword) {
      params.set("obfs", "salamander");
      params.set("obfs-password", cfg.obfsPassword);
    }
    return `hysteria2://${credential.password}@${host}:${inb.listenPort}/?${params.toString()}#${frag}`;
  }
  return null;
}

/** base64(URIs joined by \n) — the v2rayNG / Shadowrocket "subscription" flavor. */
export function renderV2ray(payload: SubPayload): { body: string; contentType: string } {
  const taken = new Set<string>();
  const uris = payload.nodes
    .map((n) => {
      const uri = v2rayUri(n, taken);
      if (!uri) return null;
      // v2rayUri registers the chosen fragment in `taken`
      return uri;
    })
    .filter((u): u is string => !!u);
  const body = Buffer.from(uris.join("\n"), "utf8").toString("base64");
  return { body, contentType: "text/plain; charset=utf-8" };
}

// ---------- Clash Meta YAML ---------------------------------------------------

function yamlScalar(v: unknown): string {
  if (typeof v === "string") {
    if (/^[A-Za-z0-9_./:-]+$/.test(v)) return v;
    return JSON.stringify(v);
  }
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v === null || v === undefined) return '""';
  return JSON.stringify(v);
}

function yamlListIndent(key: string, items: unknown[], indent: string): string[] {
  return [`${indent}${yamlScalar(key)}:`, ...items.map((i) => `${indent}  - ${yamlScalar(i)}`)];
}

/** One proxy entry in Clash Meta YAML for a given node. */
export function clashProxyBlock(node: SubNodeInput, taken?: Set<string>): Record<string, unknown> | null {
  const { inbound: inb, credential, host, username } = node;
  const name = taken ? nodeNameUnique(inb, username, taken) : nodeName(inb, username);
  if (inb.type === "vless") {
    if (!credential.uuid) return null;
    const cfg = (inb.config ?? {}) as VlessConfig;
    const proxy: Record<string, unknown> = {
      name,
      type: "vless",
      server: host,
      port: inb.listenPort,
      uuid: credential.uuid,
      udp: true,
      flow: "xtls-rprx-vision",
      tls: true,
      servername: cfg.serverName || "www.microsoft.com",
      "client-fingerprint": "chrome",
      reality: {
        enabled: true,
        "public-key": cfg.realityPublicKey ?? "",
        "short-id": cfg.shortIds?.[0] ?? "",
      },
      network: "tcp",
    };
    return proxy;
  }
  if (inb.type === "hysteria2") {
    if (!credential.password) return null;
    const cfg = (inb.config ?? {}) as Hysteria2Config;
    const proxy: Record<string, unknown> = {
      name,
      type: "hysteria2",
      server: host,
      port: inb.listenPort,
      password: credential.password,
      "skip-cert-verify": true,
    };
    if (cfg.masquerade) proxy.sn = cfg.masquerade;
    if (cfg.obfsPassword) {
      proxy.obfs = "salamander";
      proxy["obfs-password"] = cfg.obfsPassword;
    }
    if (cfg.upMbps) proxy.up = cfg.upMbps;
    if (cfg.downMbps) proxy.down = cfg.downMbps;
    return proxy;
  }
  return null;
}

/** Emit one proxy as Clash Meta YAML text (a `proxies:` list item). */
function clashProxyYaml(proxy: Record<string, unknown>): string[] {
  const lines: string[] = [];
  let first = true;
  for (const [key, value] of Object.entries(proxy)) {
    const prefix = first ? "  - " : "    ";
    first = false;
    if (Array.isArray(value)) {
      lines.push(...yamlListIndent(key, value, `  ${prefix}`));
    } else if (value !== null && typeof value === "object") {
      lines.push(`${prefix}${yamlScalar(key)}:`);
      for (const [k2, v2] of Object.entries(value as Record<string, unknown>)) {
        lines.push(`      ${yamlScalar(k2)}: ${yamlScalar(v2)}`);
      }
    } else {
      lines.push(`${prefix}${yamlScalar(key)}: ${yamlScalar(value)}`);
    }
  }
  return lines;
}

export function renderClash(payload: SubPayload, opts?: SubRouteOptions): { body: string; contentType: string } {
  const taken = new Set<string>();
  const proxies = payload.nodes
    .map((n) => clashProxyBlock(n, taken))
    .filter((p): p is Record<string, unknown> => !!p);
  const names = proxies.map((p) => String(p.name));

  const lines: string[] = [
    `# Totoro Panel subscription for ${payload.user.username}`,
    `# updated: ${new Date().toISOString()}`,
    "port: 7890",
    "socks-port: 7891",
    "allow-lan: false",
    "mode: rule",
    "log-level: info",
    "unified-delay: true",
    "external-controller: 127.0.0.1:9097",
    "proxies:",
  ];
  for (const proxy of proxies) lines.push(...clashProxyYaml(proxy));

  const groups: Array<Record<string, unknown>> = [
    {
      name: "PROXY",
      type: "select",
      proxies: ["自动选择", ...names],
    },
    {
      name: "自动选择",
      type: "url-test",
      url: "https://www.gstatic.com/generate_204",
      interval: 300,
      tolerance: 50,
      proxies: names,
    },
  ];
  lines.push("proxy-groups:");
  for (const g of groups) {
    lines.push(`  - name: ${yamlScalar(g.name)}`);
    lines.push(`    type: ${yamlScalar(g.type)}`);
    if (g.interval) lines.push(`    interval: ${yamlScalar(g.interval)}`);
    if (g.url) lines.push(`    url: ${yamlScalar(g.url)}`);
    if (g.proxies) lines.push(...yamlListIndent("proxies", g.proxies as unknown[], "    "));
  }

  lines.push("rules:");
  const plan = routePlan(opts);
  const hasBlock = plan.rules.some((r) => r.outbound === "block");
  if (hasBlock) lines.push("  - RULE-SET,reject,REJECT");
  const seen = new Set<string>();
  for (const rule of plan.rules) {
    const s = clashRuleString(rule);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    lines.push(`  - ${s}`);
  }
  // built-in fallbacks, always first-class direct rules
  lines.push("  - GEOIP,LAN,DIRECT");
  if (!plan.rules.some((r) => r.match === "geoip" && r.value === "cn")) {
    lines.push("  - GEOIP,CN,DIRECT");
  }
  lines.push(`  - MATCH,${plan.final === "block" ? "REJECT" : plan.final === "direct" ? "DIRECT" : plan.final}`);

  return { body: lines.join("\n") + "\n", contentType: "text/yaml; charset=utf-8" };
}

// ---------- sing-box client JSON -----------------------------------------------

export function singboxOutboundBlock(node: SubNodeInput, taken?: Set<string>): Record<string, unknown> | null {
  const { inbound: inb, credential, host } = node;
  const tag = taken ? nodeNameUnique(inb, node.username, taken) : nodeName(inb, node.username);
  if (inb.type === "vless") {
    if (!credential.uuid) return null;
    const cfg = (inb.config ?? {}) as VlessConfig;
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
    const cfg = (inb.config ?? {}) as Hysteria2Config;
    return {
      type: "hysteria2",
      tag,
      server: host,
      server_port: inb.listenPort,
      password: credential.password,
      obfs: cfg.obfsPassword ? { type: "salamander", password: cfg.obfsPassword } : undefined,
      tls: {
        enabled: true,
        insecure: true,
        ...(cfg.masquerade ? { server_name: cfg.masquerade } : {}),
      },
    };
  }
  return null;
}

export function renderSingbox(payload: SubPayload, opts?: SubRouteOptions): { body: string; contentType: string; warnings: string[] } {
  const outbounds: unknown[] = [];
  const tags: string[] = [];
  const taken = new Set<string>();
  for (const node of payload.nodes) {
    const outbound = singboxOutboundBlock(node, taken);
    if (outbound) {
      outbounds.push(outbound);
      tags.push(String((outbound as { tag?: string }).tag));
    }
  }
  const plan = routePlan(opts);
  const hasBlock = plan.rules.some((r) => r.outbound === "block");
  const blockOutbound = hasBlock ? [{ type: "block", tag: "block" }] : [];

  // geosite/geoip matchers were removed from sing-box 1.12+; they become
  // references to remote .srs rule-sets declared below (deduplicated)
  const ruleSets: Array<{ type: "remote"; tag: string; format: "binary"; url: string; download_detour: string }> = [];
  const geositeTag = (value: string) => `geosite-${value}`;
  for (const rule of plan.rules) {
    if (rule.match === "geosite") {
      const tag = geositeTag(rule.value);
      if (!ruleSets.some((rs) => rs.tag === tag)) {
        ruleSets.push({
          type: "remote",
          tag,
          format: "binary",
          url: `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-${rule.value}.srs`,
          download_detour: "PROXY",
        });
      }
    }
  }

  // DNS must not rely on the client's local resolver for proxied domains:
  // in a censored network the system DNS answers are poisoned, and a
  // proxy connection dialed to the poisoned IP surfaces as a certificate
  // mismatch (e.g. chatgpt.com -> a DreamHost IP serving a self-signed cert).
  // Resolve proxied domains through an IP-literal DoH server routed over
  // PROXY (the IP form avoids any bootstrap resolution loop), and keep the
  // system resolver only for domains the profile routes direct.
  const remoteDnsServer = {
    tag: "remote",
    type: "https",
    server: "1.1.1.1",
    server_port: 443,
    path: "/dns-query",
    tls: { enabled: true, server_name: "cloudflare-dns.com" },
    detour: "PROXY",
  };
  const dnsRules: Array<Record<string, unknown>> = [];
  for (const rule of plan.rules) {
    if (rule.outbound === "block") continue;
    const server = rule.outbound === "direct" ? "local" : "remote";
    if (rule.match === "geosite") {
      dnsRules.push({ rule_set: [geositeTag(rule.value)], action: "route", server });
    } else if (rule.match === "domain_suffix" || rule.match === "domain" || rule.match === "domain_keyword") {
      dnsRules.push({ [rule.match]: rule.value, action: "route", server });
    }
    // ip_cidr/geoip cannot classify a DNS query (no destination IP yet)
  }
  // mirror the route final: proxied traffic resolves remotely, direct-all
  // profiles keep local resolution instead of leaking DNS to the proxy.
  const dnsFinal = plan.final === "PROXY" ? "remote" : "local";
  const config = {
    log: { level: "info", timestamp: true },
    dns: {
      servers: [{ tag: "local", type: "local" }, remoteDnsServer],
      rules: dnsRules,
      final: dnsFinal,
    },
    inbounds: [
      { type: "tun", tag: "tun-in", interface_name: "tun0", address: ["172.19.0.1/30"], auto_route: true, strict_route: true },
    ],
    outbounds: [
      { type: "selector", tag: "PROXY", outbounds: ["自动选择", ...tags, "direct"], default: "自动选择" },
      { type: "urltest", tag: "自动选择", outbounds: tags, url: "https://www.gstatic.com/generate_204", interval: "5m0s" },
      ...outbounds,
      ...blockOutbound,
      { type: "direct", tag: "direct" },
    ],
    route: {
      rules: [
        { ip_is_private: true, outbound: "direct" },
        ...plan.rules.map(singboxRuleOut).filter((r): r is Record<string, unknown> => !!r),
      ],
      rule_set: ruleSets,
      final: plan.final,
      // outbound server domains / anything needing a bootstrap lookup use
      // the local resolver; remote DoH traffic itself goes through PROXY,
      // so routing it via "remote" here would be circular.
      default_domain_resolver: "local",
      auto_detect_interface: true,
    },
    experimental: {
      cache_file: { enabled: true },
      clash_api: { external_controller: "127.0.0.1:9090" },
    },
  };
  // urltest/selector with empty node lists are invalid — degrade gracefully
  if (tags.length === 0) {
    return {
      body: JSON.stringify(
        {
          ...config,
          dns: { servers: [{ tag: "local", type: "local" }], rules: [], final: "local" },
          outbounds: [{ type: "direct", tag: "direct" }],
          route: { ...config.route, final: "direct", rule_set: [], rules: [{ ip_is_private: true, outbound: "direct" }] },
        },
        null,
        2,
      ) + "\n",
      contentType: "application/json; charset=utf-8",
      warnings: plan.warnings,
    };
  }
  return { body: JSON.stringify(config, null, 2) + "\n", contentType: "application/json; charset=utf-8", warnings: plan.warnings };
}

// ---------- route rules -----------------------------------------------------
function routePlan(opts?: SubRouteOptions): {
  rules: SubRouteRule[];
  final: string;
  warnings: string[];
} {
  const profile = resolveProfile(
    opts?.profile
      ? {
          id: opts.profile.id,
          name: opts.profile.name,
          routeRules: opts.profile.rules,
          finalOutbound: opts.profile.finalOutbound,
          options: opts.profile.options,
        }
      : null,
  );
  // a pre-resolved profile carries parse warnings from the first pass —
  // re-resolution only sees the cleaned rules, so merge them back
  const warnings = [...(opts?.profile?.warnings ?? []), ...profile.warnings];
  const effective = effectiveRulesForProfile(profile);
  return { rules: effective.rules, final: effective.final, warnings };
}

/** Map an abstract rule to a sing-box route rule object; null = skip. */
function singboxRuleOut(rule: SubRouteRule): Record<string, unknown> | null {
  // sing-box 1.12 removed the built-in geosite database: geosite:cn becomes
  // a rule_set reference declared in route.rule_set (see renderSingbox).
  // geoip private/cn stay native (built-in geoip db is still supported);
  // other geoip values likewise map natively.
  if (rule.match === "geosite") {
    return { rule_set: [`geosite-${rule.value}`], outbound: rule.outbound };
  }
  const match = singboxMatchOf(rule.match);
  if (!match) return null;
  if (match === "rule_set") return { rule_set: [rule.value], outbound: rule.outbound };
  return { [match]: rule.match === "ip_cidr" ? [rule.value] : rule.value, outbound: rule.outbound };
}

/** Map an abstract rule to a Clash Meta rule string; null = skip. */
function clashRuleString(rule: SubRouteRule): string | null {
  const head = clashMatchOf(rule.match);
  if (!head) return null;
  return `${head},${rule.value},${rule.outbound === "PROXY" ? "PROXY" : rule.outbound.toUpperCase()}`;
}

// ---------- dispatcher -----------------------------------------------------------

export function renderSubscription(
  payload: SubPayload,
  format: SubFormat,
  opts?: SubRouteOptions,
): { body: string; contentType: string } {
  if (format === "singbox") return renderSingbox(payload, opts);
  if (format === "v2ray") return renderV2ray(payload);
  return renderClash(payload, opts);
}
