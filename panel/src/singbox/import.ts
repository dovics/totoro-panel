/**
 * Reverse-parse an existing remote sing-box config.json into the panel's
 * data model (HYPE-97). This is the pure, side-effect-free half of the
 * import pipeline: raw JSON text (+ optional extra PEM files fetched from
 * the server for path-based TLS) in, a structured import plan out.
 *
 * The plan classifies every inbound into:
 *  - green  (importable):  VLESS+Reality(+Vision), Hysteria2 with full TLS
 *  - yellow (needs attention): derivable/confirmable issues — Reality pubkey
 *    derivation, tag/port/username conflicts, non-Vision flow users
 *  - red    (cannot map): other inbound protocols, non-direct outbounds,
 *    route/dns blocks — listed explicitly, never silently dropped
 *
 * Credentials are preserved verbatim (uuid/password) — that is the whole
 * point: existing share links keep working after the panel takes over.
 */

import * as nodeCrypto from "node:crypto";

// ---------- input ------------------------------------------------------------

export type RawVlessUser = {
  name?: string;
  uuid?: string;
  flow?: string;
};

export type RawInbound = {
  type: string;
  tag?: string;
  listen?: string;
  listen_port?: number;
  users?: Array<RawVlessUser & { password?: string }>;
  tls?: {
    enabled?: boolean;
    server_name?: string;
    certificate?: string;
    certificate_path?: string;
    key?: string;
    key_path?: string;
    reality?: {
      enabled?: boolean;
      private_key?: string;
      short_id?: string[];
      handshake?: { server?: string; server_port?: number };
    };
  };
  obfs?: { type?: string; password?: string };
  masquerade?: string;
  up_mbps?: number;
  down_mbps?: number;
  [k: string]: unknown;
};

export type RemoteConfig = {
  log?: { level?: string };
  inbounds?: RawInbound[];
  outbounds?: Array<{ type?: string; tag?: string; [k: string]: unknown }>;
  route?: unknown;
  dns?: unknown;
  experimental?: unknown;
};

/** Extra TLS material fetched from the server (path-based certificates). */
export type FetchedFiles = Record<string, string>;

// ---------- output (import plan) ---------------------------------------------

export type ImportLevel = "ok" | "warn" | "unsupported";

export type PlannedUser = {
  /** Original name on the remote config (null = missing). */
  remoteName: string | null;
  /** Username the panel DB will receive (defaults applied, deduplicated). */
  username: string;
  /** Verbatim credential material — encrypted only when written to the DB. */
  uuid?: string;
  password?: string;
  /** "ok" | issue codes (non-vision flow, missing credential, …). */
  warnings: string[];
  /** Marks a `u_<12hex>` style name — likely an old panel user to merge. */
  possiblePanelUser: boolean;
  level: ImportLevel;
};

export type PlannedInbound = {
  /** Remote index in config.inbounds. */
  index: number;
  type: "vless" | "hysteria2";
  /** Sanitized tag (collision-renamed when needed). */
  tag: string;
  originalTag: string;
  listen: string;
  listenPort: number;
  enabled: boolean;
  /** Panel-shaped inbound config (unmasked; only the DB stores it). */
  config: {
    serverName?: string;
    realityPrivateKey?: string;
    realityPublicKey?: string;
    shortIds?: string[];
    masquerade?: string;
    obfsPassword?: string;
    upMbps?: number;
    downMbps?: number;
    tlsCert?: string;
    tlsKey?: string;
  };
  users: PlannedUser[];
  /** Inbound-level notes (pubkey derivation, cert fallback, renames). */
  warnings: string[];
  level: ImportLevel;
};

export type UnmappedItem = {
  kind: "inbound" | "outbound" | "route" | "dns" | "other";
  name: string;
  reason: string;
};

export type ManagedCheck = {
  managed: boolean;
  reason: string;
};

export type ImportPlan = {
  managed: ManagedCheck;
  inbounds: PlannedInbound[];
  /** Users present on the remote but bound to no importable inbound. */
  orphanUsers: PlannedUser[];
  unmapped: UnmappedItem[];
  /** Server-level notes (log level etc). */
  notes: string[];
};

// ---------- helpers ----------------------------------------------------------

const TAG_FORBIDDEN = /[^a-zA-Z0-9_ -]/;

/** Sanitize a remote tag into the panel's tag rules; `used` tracks collisions. */
export function sanitizeTag(rawTag: string, used: Set<string>): { tag: string; renamed: boolean } {
  let base = (rawTag || "").trim().replace(/\s+/g, "-").replace(TAG_FORBIDDEN, "");
  if (!base) base = "imported-inbound";
  if (base.length > 64) base = base.slice(0, 64);
  let tag = base;
  let n = 2;
  while (used.has(tag)) tag = `${base}-${n++}`;
  used.add(tag);
  return { tag, renamed: tag !== rawTag };
}

export function sanitizeUsername(raw: string, used: Set<string>): string {
  const base = raw.trim().slice(0, 64) || "imported";
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let n = 2;
  while (used.has(`${base}-${n}`)) n++;
  const out = `${base}-${n}`;
  used.add(out);
  return out;
}

/** Last-4 fingerprint for preview responses (never the plaintext). */
export function fingerprint(secret: string | undefined): string | null {
  if (!secret) return null;
  return `***${secret.slice(-4)}`;
}

/**
 * Derive the Reality public key from the private key (pure crypto, the
 * inverse of generate.ts#realityKeypairLocal): base64url raw key -> PKCS#8
 * DER -> createPrivateKey -> createPublicKey -> SPKI tail 32 bytes.
 */
export function deriveRealityPublicKey(privateKeyB64url: string): string {
  const raw = Buffer.from(privateKeyB64url, "base64url");
  if (raw.length !== 32) {
    throw new Error(`Reality 私钥长度异常（${raw.length} 字节，应为 32）`);
  }
  // PKCS#8 wrapper for a 32-byte X25519 private key
  const pkcs8 = Buffer.concat([
    Buffer.from("302e020100300506032b656e04220420", "hex"),
    raw,
  ]);
  const key = nodeCrypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const pub = nodeCrypto.createPublicKey(key);
  const spki = pub.export({ format: "der", type: "spki" }) as Buffer;
  return b64urlNoPad(spki.subarray(-32));
}

function b64urlNoPad(buf: Uint8Array): string {
  return Buffer.from(buf).toString("base64url");
}

// ---------- managed detection --------------------------------------------------

/** 1.x units embed "Managed by totoro-panel"; 2.x uses "managed by totoro-panel". */
export function unitLooksManaged(unit: string): boolean {
  return /Managed by totoro-panel/i.test(unit || "");
}

/**
 * Panel-managed configs are recognizable: only direct/system outbounds, all
 * users named `u_<12hex>`. Anything else with a non-direct outbound is NOT
 * ours (the renderer never emits those).
 */
export function detectManaged(config: RemoteConfig, systemdUnit: string | null): ManagedCheck {
  if (systemdUnit && unitLooksManaged(systemdUnit)) {
    return { managed: true, reason: "systemd unit 由 totoro-panel 生成" };
  }
  const users = (config.inbounds ?? []).flatMap((i) => i.users ?? []);
  if (users.length === 0) {
    return { managed: false, reason: "" };
  }
  const allPanelStyle = users.every((u) => !u.name || /^u_[0-9a-f]{12}$/.test(u.name));
  const outbounds = config.outbounds ?? [];
  const nonDirect = outbounds.filter(
    (o) => o.type !== "direct" && o.type !== "selector" && o.type !== "block" && o.type !== "dns",
  );
  if (allPanelStyle && nonDirect.length === 0) {
    return {
      managed: true,
      reason: "配置特征与面板渲染结果一致（仅 direct 出站 + u_* 用户名），走正常部署即可",
    };
  }
  return { managed: false, reason: "" };
}

// ---------- main parser ---------------------------------------------------------

const FLOW_VISION = "xtls-rprx-vision";

export type PemFetch = {
  /** certificate/key file paths that should be `cat`-ed from the server. */
  paths: string[];
};

export type ParseInput = {
  configText: string;
  /** PEM contents fetched by the caller for the paths below (may be partial). */
  fetchedFiles?: FetchedFiles;
  /** Files the caller could NOT fetch (path -> error). */
  fetchErrors?: Record<string, string>;
  /** Tags/usernames already present in the panel DB for this server. */
  existingTags?: string[];
  existingUsernames?: string[];
  /** `/proc`-style systemd unit content for managed detection. */
  systemdUnit?: string | null;
};

export function parseRemoteConfig(input: ParseInput): ImportPlan {
  const notes: string[] = [];
  let config: RemoteConfig;
  try {
    config = JSON.parse(input.configText) as RemoteConfig;
  } catch (e) {
    throw new Error(`远端配置不是有效 JSON：${(e as Error).message}`);
  }
  if (!config || !Array.isArray(config.inbounds)) {
    throw new Error("远端配置缺少 inbounds 数组，不是 sing-box 服务端配置");
  }

  const managed = detectManaged(config, input.systemdUnit ?? null);

  const unmapped: UnmappedItem[] = [];
  const usedTags = new Set([...(input.existingTags ?? [])]);
  const usedUsernames = new Set([...(input.existingUsernames ?? [])]);
  const fetched = input.fetchedFiles ?? {};
  const fetchErrors = input.fetchErrors ?? {};
  const plan: PlannedInbound[] = [];
  const assignedUsers: PlannedUser[] = [];

  (config.inbounds ?? []).forEach((inb, index) => {
    const type = String(inb.type ?? "");
    if (type !== "vless" && type !== "hysteria2") {
      unmapped.push({
        kind: "inbound",
        name: `${type || "unknown"}${inb.tag ? ` (${inb.tag})` : ""}${inb.listen_port ? ` :${inb.listen_port}` : ""}`,
        reason: `面板仅支持 VLESS+Reality 与 Hysteria2 入站，${type || "未知类型"} 无法映射（导入后该入站不再出现在面板渲染的配置中）`,
      });
      return;
    }

    const warnings: string[] = [];
    const cfg: PlannedInbound["config"] = {};
    let level: ImportLevel = "ok";

    // tag / listen / port
    const originalTag = inb.tag ?? "";
    const { tag, renamed } = sanitizeTag(originalTag, usedTags);
    if (renamed) {
      warnings.push(`标签「${originalTag || "(空)"}」不合规或冲突，将改名为「${tag}」`);
      level = "warn";
    }
    const listen = inb.listen || "::";
    const listenPort = Number(inb.listen_port ?? 0);
    if (!listenPort || listenPort < 1 || listenPort > 65535) {
      warnings.push(`监听端口缺失或非法（${inb.listen_port ?? "未设置"}），导入前请修正`);
      level = "warn";
    }

    // users (credential verbatim)
    const users: PlannedUser[] = [];
    const rawUsers = Array.isArray(inb.users) ? inb.users : [];
    rawUsers.forEach((ru, uIdx) => {
      const uWarnings: string[] = [];
      const remoteName = typeof ru.name === "string" && ru.name.trim() ? ru.name.trim() : null;
      const username = sanitizeUsername(remoteName ?? `imported-${uIdx + 1}`, usedUsernames);
      if (remoteName === null) {
        uWarnings.push("远端用户缺少 name，已自动命名");
      }
      const possiblePanelUser = !!remoteName && /^u_[0-9a-f]{12}$/.test(remoteName);
      if (possiblePanelUser) {
        uWarnings.push("用户名符合面板自动生成格式（u_*），疑似旧面板用户，可导入后合并");
      }
      let uuid: string | undefined;
      let password: string | undefined;
      if (type === "vless") {
        uuid = typeof ru.uuid === "string" ? ru.uuid : undefined;
        if (!uuid) uWarnings.push("缺少 uuid 凭证，导入后需重新生成（旧链接将失效）");
        if (ru.flow && ru.flow !== FLOW_VISION) {
          uWarnings.push(`flow 为 ${ru.flow}，面板渲染固定使用 xtls-rprx-vision，导入后该用户的旧客户端需要把 flow 改回 vision 才能连接`);
        }
      } else {
        password = typeof ru.password === "string" ? ru.password : undefined;
        if (!password) uWarnings.push("缺少 password 凭证，导入后需重新生成（旧链接将失效）");
      }
      users.push({
        remoteName,
        username,
        ...(uuid ? { uuid } : {}),
        ...(password ? { password } : {}),
        warnings: uWarnings,
        possiblePanelUser,
        level: uWarnings.length ? "warn" : "ok",
      });
    });
    if (rawUsers.length === 0) {
      warnings.push("该入站没有任何用户，导入后需手动绑定用户");
      level = "warn";
    }

    if (type === "vless") {
      const tls = inb.tls;
      const reality = tls?.reality;
      const privateKey = reality?.private_key;
      if (!tls?.enabled || !reality?.enabled) {
        warnings.push("未启用 TLS+Reality（面板仅支持 Reality 入站），无法映射");
        unmapped.push({
          kind: "inbound",
          name: `vless (${originalTag || tag}) :${listenPort}`,
          reason: "vless 入站未启用 reality，面板渲染器仅支持 VLESS+Reality",
        });
        return;
      }
      if (!privateKey) {
        warnings.push("缺少 reality.private_key，无法导入（公钥/私钥都无法恢复）");
        unmapped.push({
          kind: "inbound",
          name: `vless (${originalTag || tag}) :${listenPort}`,
          reason: "缺少 Reality 私钥，导入后客户端将无法验证",
        });
        return;
      }
      cfg.realityPrivateKey = privateKey;
      try {
        cfg.realityPublicKey = deriveRealityPublicKey(privateKey);
      } catch (e) {
        warnings.push(`公钥推导失败：${(e as Error).message}（分享链接将缺 pbk 参数，需手动补公钥）`);
        level = "warn";
      }
      const serverName = tls?.server_name || reality?.handshake?.server || "";
      cfg.serverName = serverName || "www.microsoft.com";
      if (!serverName) {
        warnings.push("未设置 tls.server_name，已回退为 www.microsoft.com");
        level = "warn";
      }
      cfg.shortIds = Array.isArray(reality?.short_id) ? reality.short_id.filter((s): s is string => typeof s === "string") : [];
      if (cfg.shortIds.length === 0) {
        warnings.push("未设置 reality.short_id（旧客户端可能带 sid 参数，需确认）");
        level = "warn";
      }
    } else {
      // hysteria2
      if (inb.obfs?.password) {
        if (inb.obfs.type && inb.obfs.type !== "salamander") {
          warnings.push(`obfs 类型为 ${inb.obfs.type}，面板渲染固定为 salamander`);
          level = "warn";
        }
        cfg.obfsPassword = inb.obfs.password;
      }
      if (inb.masquerade) cfg.masquerade = String(inb.masquerade);
      if (typeof inb.up_mbps === "number") cfg.upMbps = inb.up_mbps;
      if (typeof inb.down_mbps === "number") cfg.downMbps = inb.down_mbps;

      const tls = inb.tls ?? {};
      const cert = typeof tls.certificate === "string" ? tls.certificate : undefined;
      const key = typeof tls.key === "string" ? tls.key : undefined;
      const certPath = typeof tls.certificate_path === "string" ? tls.certificate_path : undefined;
      const keyPath = typeof tls.key_path === "string" ? tls.key_path : undefined;

      if (cert && key) {
        cfg.tlsCert = cert;
        cfg.tlsKey = key;
      } else if (certPath && keyPath) {
        const c = fetched[certPath];
        const k = fetched[keyPath];
        if (c && k) {
          cfg.tlsCert = c;
          cfg.tlsKey = k;
          warnings.push(`证书从服务器文件读取：${certPath} / ${keyPath}`);
        } else {
          const why = fetchErrors[certPath] ?? fetchErrors[keyPath] ?? "文件拉取失败";
          warnings.push(`证书在服务器文件 ${certPath}，拉取失败（${why}）——需手动粘贴证书内容，绝不自动换新证书（会破坏客户端）`);
          level = "warn";
        }
      } else {
        warnings.push("缺少 TLS 证书/私钥（内联或路径均未提供），需补全后才能部署");
        level = "warn";
      }
    }

    plan.push({
      index,
      type,
      tag,
      originalTag,
      listen,
      listenPort,
      enabled: inb.enabled !== false,
      config: cfg,
      users,
      warnings,
      level,
    });
    assignedUsers.push(...users);
  });

  // outbounds / route / dns — never silently dropped
  for (const out of config.outbounds ?? []) {
    const t = String(out.type ?? "unknown");
    if (t === "direct") continue;
    unmapped.push({
      kind: "outbound",
      name: `${t}${out.tag ? ` (${out.tag})` : ""}`,
      reason: "面板渲染只生成 direct 出站；导入后此出站不会保留",
    });
  }
  if (config.route !== undefined) {
    unmapped.push({
      kind: "route",
      name: "route",
      reason: "路由规则不在本期导入范围，面板将按自身模板渲染路由",
    });
  }
  if (config.dns !== undefined) {
    unmapped.push({
      kind: "dns",
      name: "dns",
      reason: "DNS 设置不在本期导入范围，面板将按自身模板渲染",
    });
  }
  if (config.log?.level && config.log.level !== "info") {
    notes.push(`远端日志级别为 ${config.log.level}（面板默认 info，可在服务器设置中调整）`);
  }

  // remote users that ended up on no importable inbound
  const seen = new Set(assignedUsers.map((u) => `${u.username}`));
  const orphanUsers: PlannedUser[] = [];
  for (const inb of config.inbounds) {
    if (inb.type === "vless" || inb.type === "hysteria2") continue;
    for (const ru of inb.users ?? []) {
      const remoteName = typeof ru.name === "string" && ru.name.trim() ? ru.name.trim() : null;
      const username = sanitizeUsername(remoteName ?? "imported", usedUsernames);
      if (seen.has(username)) continue;
      seen.add(username);
      orphanUsers.push({
        remoteName,
        username,
        ...(ru.uuid ? { uuid: ru.uuid } : {}),
        ...(ru.password ? { password: ru.password } : {}),
        warnings: [`仅出现在不支持协议（${inb.type}）的入站上，凭证无法独立导入`],
        possiblePanelUser: !!remoteName && /^u_[0-9a-f]{12}$/.test(remoteName),
        level: "warn",
      });
    }
  }

  return { managed, inbounds: plan, orphanUsers, unmapped, notes };
}
