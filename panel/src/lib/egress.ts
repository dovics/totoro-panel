import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "../db";
import { settings } from "../db/schema";

/**
 * Local mixed egress (HYPE-96): the panel machine gets its own HTTP+SOCKS
 * mixed inbound on the managed local sing-box instance, chaining to a
 * remote server's node (VLESS+Reality / Hysteria2) so scripts can simply
 * set http_proxy=127.0.0.1:PORT and exit through e.g. the vultr IP.
 *
 * Storage: the `settings` table under the key `local_egress`. This is a
 * panel service switch — NOT a servers row — so it never pollutes the
 * server list.
 */

export const LOCAL_EGRESS_KEY = "local_egress";

export type LocalEgressAuth = { username: string; password: string };

export type LocalEgressConfig = {
  enabled: boolean;
  listenHost: string;
  port: number;
  /** Empty username+password = loopback-only, no mixed auth (default). */
  auth: LocalEgressAuth;
  /** Chain target: which remote server's inbound the egress forwards to. */
  chainServerId: string | null;
  chainInboundId: string | null;
  /** Outbound when the chain target is unusable: 'direct' (default). */
  fallback: "direct";
  /**
   * HYPE-112: pull the local instance up automatically when the panel
   * boots, so the proxy survives panel/container restarts. Defaults to
   * on — a record missing the field keeps the enabled-behaviour.
   */
  autoStart: boolean;
};

export const LOCAL_EGRESS_DEFAULT: LocalEgressConfig = {
  enabled: false,
  listenHost: "127.0.0.1",
  port: 2080,
  auth: { username: "", password: "" },
  chainServerId: null,
  chainInboundId: null,
  fallback: "direct",
  autoStart: true,
};

/** Empty-able auth shape: "" means "not set". */
const authShape = z
  .object({
    username: z.string().max(128).optional().default(""),
    password: z.string().max(128).optional().default(""),
  })
  .optional()
  .default({ username: "", password: "" });

export const localEgressUpdate = z.object({
  enabled: z.boolean().optional(),
  listenHost: z
    .string()
    .max(64)
    .optional()
    .refine(
      (v) =>
        v === undefined ||
        v === "" ||
        v === "localhost" ||
        /^(\d{1,3}\.){3}\d{1,3}$/.test(v) ||
        /^[0-9a-fA-F:]+$/.test(v),
      { message: "listenHost 需为合法 IP 或 localhost" },
    ),
  port: z.number().int().min(1).max(65535).optional(),
  auth: authShape,
  /** Empty string clears the chain target. */
  chainServerId: z.string().max(64).optional(),
  chainInboundId: z.string().max(64).optional(),
  /** HYPE-112: start the local instance automatically on panel boot. */
  autoStart: z.boolean().optional(),
});

export type LocalEgressUpdate = z.infer<typeof localEgressUpdate>;

export type LocalEgressValidationError = { ok: false; error: string };

function coerceAuth(auth: unknown): LocalEgressAuth {
  const a = (auth ?? {}) as Partial<LocalEgressAuth> | null;
  return { username: a?.username ?? "", password: a?.password ?? "" };
}

/** Parse a stored JSON value, degrading to defaults on any mismatch. */
export function parseLocalEgress(raw: unknown): LocalEgressConfig {
  if (!raw || typeof raw !== "string") return { ...LOCAL_EGRESS_DEFAULT };
  try {
    const v = JSON.parse(raw) as Partial<LocalEgressConfig>;
    const port = Number(v.port);
    return {
      enabled: !!v.enabled,
      listenHost: typeof v.listenHost === "string" && v.listenHost ? v.listenHost : "127.0.0.1",
      port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 2080,
      auth: coerceAuth(v.auth),
      chainServerId: typeof v.chainServerId === "string" && v.chainServerId ? v.chainServerId : null,
      chainInboundId:
        typeof v.chainInboundId === "string" && v.chainInboundId ? v.chainInboundId : null,
      fallback: "direct",
      autoStart: v.autoStart === undefined ? true : !!v.autoStart,
    };
  } catch {
    return { ...LOCAL_EGRESS_DEFAULT };
  }
}

export function getLocalEgress(): LocalEgressConfig {
  const row = getDb().select().from(settings).where(eq(settings.key, LOCAL_EGRESS_KEY)).all()[0];
  return parseLocalEgress(row?.value);
}

export function saveLocalEgress(config: LocalEgressConfig): void {
  getDb()
    .insert(settings)
    .values({ key: LOCAL_EGRESS_KEY, value: JSON.stringify(config), updatedAt: new Date().toISOString() })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: JSON.stringify(config), updatedAt: new Date().toISOString() },
    })
    .run();
}

/**
 * Merge a validated partial update onto the stored config. Password input
 * is never masked here — masking happens in the API layer — but an omitted
 * password field means "keep existing" (edit-form semantics, like HYPE-93
 * server secrets).
 */
export function mergeLocalEgress(update: LocalEgressUpdate, current: LocalEgressConfig): LocalEgressConfig {
  const next: LocalEgressConfig = {
    ...current,
    ...(update.enabled !== undefined ? { enabled: update.enabled } : {}),
    ...(update.listenHost !== undefined && update.listenHost !== ""
      ? { listenHost: update.listenHost === "localhost" ? "127.0.0.1" : update.listenHost }
      : {}),
    ...(update.port !== undefined ? { port: update.port } : {}),
    ...(update.chainServerId !== undefined
      ? { chainServerId: update.chainServerId === "" ? null : update.chainServerId }
      : {}),
    ...(update.chainInboundId !== undefined
      ? { chainInboundId: update.chainInboundId === "" ? null : update.chainInboundId }
      : {}),
    ...(update.autoStart !== undefined ? { autoStart: update.autoStart } : {}),
  };
  if (update.auth !== undefined) {
    next.auth = {
      username: update.auth.username ?? "",
      // undefined = keep stored password (edit form); "" = explicit clear
      password: update.auth.password ?? next.auth.password ?? "",
    };
    // username cleared but password kept (or vice versa) is fine for mixed auth
  }
  return next;
}

/** Human summary for audit lines; password never included. */
export function egressAuditSummary(cfg: LocalEgressConfig): string {
  const chain = cfg.chainServerId ? `chain=${cfg.chainServerId}/${cfg.chainInboundId ?? "-"}` : "chain=none";
  const auth = cfg.auth.username || cfg.auth.password ? "auth=on" : "auth=off";
  const auto = `autostart=${cfg.autoStart !== false ? "on" : "off"}`;
  return `enabled=${cfg.enabled} listen=${cfg.listenHost}:${cfg.port} ${chain} ${auth} ${auto}`;
}
