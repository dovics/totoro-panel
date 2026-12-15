import { createServer } from "node:net";
import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { servers, inbounds, userInbound, users } from "../db/schema";
import { decrypt } from "../lib/crypto";
import { LOCAL_SERVER_ID, isLocalInstanceId } from "../lib/local-instance";
import { chainOutbound } from "./render";
import type { LocalEgressConfig } from "../lib/egress";

/**
 * Local egress pipeline glue (HYPE-96). Resolves the chain target into a
 * concrete sing-box outbound using the SAME credential source as share
 * links and subscriptions (user_inbound.credential, AES-GCM decrypted),
 * and pre-checks that the mixed listen port is free before an apply.
 */

export type EgressChainResolution =
  | { ok: true; outbound: Record<string, unknown>; /** Proxy user whose credential the chain carries. */
      userId: string }
  | { ok: false; reason: string };

/** sing-box mixed inbound tag used for the local egress. */
export const EGRESS_MIXED_TAG = "egress-mixed";

/**
 * Resolve egress.chainServerId + chainInboundId into a concrete client
 * outbound. Any problem (missing server, disabled/missing inbound, no
 * usable credential) yields a structured reason so apply can degrade to
 * direct with a warning instead of failing the whole config.
 */
export function resolveEgressChain(egress: LocalEgressConfig): EgressChainResolution {
  if (!egress.chainServerId || !egress.chainInboundId) {
    return { ok: false, reason: "未选择链路目标（服务器/节点）" };
  }
  // HYPE-106: the local instance is not a servers row, so chaining to the
  // local instance itself is a configuration error, not a resolvable target.
  if (isLocalInstanceId(egress.chainServerId)) {
    return { ok: false, reason: "链路目标不能是本机实例" };
  }
  const db = getDb();
  const [server] = db.select().from(servers).where(eq(servers.id, egress.chainServerId)).all();
  if (!server) return { ok: false, reason: "链路目标服务器不存在" };

  const [inb] = db
    .select()
    .from(inbounds)
    .where(eq(inbounds.id, egress.chainInboundId))
    .all();
  if (!inb || inb.serverId !== egress.chainServerId) {
    return { ok: false, reason: "链路目标节点不存在或不属于该服务器" };
  }
  if (!inb.enabled) return { ok: false, reason: `节点 ${inb.tag} 已停用` };

  // Credential: reuse an existing user-inbound link (same source as share
  // links / subscriptions). Prefer an enabled, unexpired member.
  const links = db.select().from(userInbound).where(eq(userInbound.inboundId, inb.id)).all();
  if (!links.length) return { ok: false, reason: `节点 ${inb.tag} 上没有可用用户凭证` };
  const userById = new Map(db.select().from(users).all().map((u) => [u.id, u]));
  const now = new Date().toISOString();
  const ranked = links
    .map((l) => ({ link: l, user: userById.get(l.userId) }))
    .filter((x) => !!x.user)
    .sort((a, b) => {
      const okA = a.user!.enabled && !(a.user!.expiresAt && a.user!.expiresAt <= now) ? 0 : 1;
      const okB = b.user!.enabled && !(b.user!.expiresAt && b.user!.expiresAt <= now) ? 0 : 1;
      return okA - okB;
    });
  const chosen = ranked[0];
  let credential: { uuid?: string; password?: string } = {};
  try {
    credential = JSON.parse(decrypt(chosen.link.credential as string));
  } catch {
    return { ok: false, reason: `节点 ${inb.tag} 的凭证解密失败` };
  }

  const host = server.publicHost || server.host;
  if (!host) return { ok: false, reason: `服务器 ${server.name} 未配置出口地址` };

  const outbound = chainOutbound({
    inbound: inb,
    credential,
    host,
    tag: `chain-${server.name.replace(/[^a-zA-Z0-9_-]/g, "") || server.id.slice(0, 8)}`,
  });
  if (!outbound) {
    return { ok: false, reason: `节点 ${inb.tag} 缺少可用的客户端凭证（uuid/password）` };
  }
  return { ok: true, outbound, userId: chosen.link.userId };
}

/** True when no other listener holds the port (try-bind probe). */
export function isPortFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => {
      srv.close(() => resolve(true));
    });
    try {
      srv.listen(port, host === "::" || host === "" ? undefined : host);
    } catch {
      resolve(false);
    }
  });
}

export function egressStatusInput(egress: LocalEgressConfig, localServerId: string) {
  return { egress, localServerId };
}

/**
 * Guard used by the API before an apply: when egress is enabled the mixed
 * port must actually be bindable on the configured listen host, otherwise
 * sing-box would start and immediately die (or steal another service's
 * port semantics).
 *
 * Exception: when our own managed local sing-box is already running with
 * the egress bound to exactly this address (i.e. the user is EDITING a
 * live egress — changing auth or chain target), the re-bind succeeds after
 * the restart, so our own listener must not be reported as a conflict.
 */
export async function egressPortConflict(
  egress: LocalEgressConfig,
  ctx: { running: boolean; appliedPort?: number | null; appliedHost?: string | null } = { running: false },
): Promise<string | null> {
  if (!egress.enabled) return null;
  if (
    ctx.running &&
    ctx.appliedPort === egress.port &&
    (ctx.appliedHost ?? "127.0.0.1") === egress.listenHost
  ) {
    return null;
  }
  const free = await isPortFree(egress.listenHost, egress.port);
  if (!free) {
    return `端口 ${egress.listenHost}:${egress.port} 已被占用，请更换端口或停止占用进程`;
  }
  return null;
}

/** The local instance id (HYPE-106): a fixed runtime key, no servers row. */
export { LOCAL_SERVER_ID, isLocalInstanceId };
