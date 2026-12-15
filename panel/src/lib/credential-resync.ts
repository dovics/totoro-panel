/**
 * Re-apply pipeline glue for credential-affecting changes (HYPE-99).
 *
 * When a user's credential changes (rotate, membership create, enable
 * toggle), every sing-box instance whose config renders that user must be
 * re-applied — otherwise the client (share links / subscriptions / local
 * egress chain) holds a credential the server core has never seen, and the
 * proxy link breaks with auth errors on both ends.
 *
 * Local servers run the standard apply pipeline; SSH servers run the full
 * remote deploy pipeline (render -> check -> backup -> atomic mv ->
 * restart -> health check). Every attempt lands in the audit trail, and a
 * failure is surfaced to the caller instead of being swallowed: the panel
 * must not pretend "credentials rotated" while the fleet still runs the
 * old ones.
 */
import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { servers, inbounds, userInbound, configState } from "../db/schema";
import { applyLocal } from "../singbox/apply";
import { remoteDeploy, renderForServer, type DeployResult } from "../singbox/remote-deploy";
import { snapshotRevision } from "../singbox/revisions";
import { isLocalInstanceId } from "./local-instance";
import { recordAudit, type AuditActor } from "./audit";

export type ResyncSummary = {
  /** Server ids that were part of the change set (deduped, order stable). */
  serverIds: string[];
  /** Per-server apply/deploy result. */
  results: Array<{ serverId: string; ok: boolean; error?: string; revision?: number }>;
  /** True when every touched server re-applied successfully. */
  allOk: boolean;
};

/** Servers that currently render this user into their config. */
export function serversForUser(userId: string): string[] {
  const db = getDb();
  const membershipInboundIds = new Set(
    db
      .select()
      .from(userInbound)
      .all()
      .filter((l) => l.userId === userId)
      .map((l) => l.inboundId),
  );
  const serverIds = [
    ...new Set(
      db
        .select()
        .from(inbounds)
        .all()
        .filter((i) => membershipInboundIds.has(i.id))
        .map((i) => i.serverId),
    ),
  ];
  // HYPE-99: the local egress chain outbound embeds one member's credential
  // (same source as share links). When THIS user is the chain's credential,
  // the panel's own local instance must also be re-applied or its chain
  // keeps authenticating with the old secret.
  try {
    const { getLocalEgress } = require("./egress") as typeof import("./egress");
    const { resolveEgressChain, LOCAL_SERVER_ID } = require("../singbox/egress") as typeof import("../singbox/egress");
    const egress = getLocalEgress();
    if (egress.enabled && egress.chainServerId) {
      const chain = resolveEgressChain(egress);
      if (chain.ok && chain.userId === userId && !serverIds.includes(LOCAL_SERVER_ID)) {
        serverIds.push(LOCAL_SERVER_ID);
      }
    }
  } catch {
    // egress module unavailable (e.g. early bootstrap) — membership-based
    // resolution above is still correct for the non-egress case
  }
  return serverIds;
}

/** Servers that host any of the given inbounds (deduped, order stable). */
export function serversForInbounds(inboundIds: string[]): string[] {
  if (!inboundIds.length) return [];
  const db = getDb();
  const idSet = new Set(inboundIds);
  return [
    ...new Set(
      db
        .select()
        .from(inbounds)
        .all()
        .filter((i) => idSet.has(i.id))
        .map((i) => i.serverId),
    ),
  ];
}

/**
 * Re-apply the config of every given server so the running sing-box picks
 * up the credential change. Sequential on purpose: each server runs its
 * own SSH session / local restart, and one failure must not abort the
 * others.
 */
export async function reapplyServersForCredentials(
  serverIds: string[],
  opts: { actor: AuditActor; reason: string; ip?: string | null },
): Promise<ResyncSummary> {
  const db = getDb();
  const results: ResyncSummary["results"] = [];
  for (const serverId of [...new Set(serverIds)]) {
    const [srv] = db.select().from(servers).where(eq(servers.id, serverId)).all();
    if (!srv && !isLocalInstanceId(serverId)) {
      results.push({ serverId, ok: false, error: "服务器不存在" });
      continue;
    }
    // HYPE-106: the local instance has no servers row — resolve by id; a
    // legacy type='local' row (pre-migration DB) takes the same local path.
    if (isLocalInstanceId(serverId) || (srv && srv.type === "local")) {
      const local = await applyLocal(serverId, {
        kind: "apply",
        summary: `凭证变更联动重下发：${opts.reason}`,
        actor: opts.actor,
      });
      results.push(
        local.ok
          ? { serverId, ok: true, revision: local.revision }
          : { serverId, ok: false, error: local.error },
      );
    } else if (srv.type === "ssh") {
      // HYPE-109: render BEFORE deploying so a render error never touches the
      // remote host, and so the success path can stamp config_state with the
      // exact JSON that went out — without the stamp the drift detector would
      // keep flagging the server even though the fresh credential is live.
      let rendered: ReturnType<typeof renderForServer>;
      try {
        rendered = renderForServer(srv.id);
      } catch (e) {
        rendered = null as never;
      }
      const deploy: DeployResult = rendered
        ? await remoteDeploy({
            id: srv.id,
            name: srv.name,
            host: srv.host,
            port: srv.port,
            username: srv.username,
            authMode: srv.authMode,
            secretEnc: srv.secretEnc,
          })
        : { ok: false, stage: "render", error: "渲染失败" };
      if (deploy.ok) {
        // Mirror the manual remote-apply route: snapshot + config_state stamp
        // so revisions/rollback and the drift detector stay uniform for
        // servers resynced automatically.
        let revision: number | undefined;
        try {
          revision = snapshotRevision({
            serverId: srv.id,
            renderedJson: rendered.json,
            kind: "apply",
            summary: `凭证变更联动重下发：${opts.reason}`,
            panelUserId: opts.actor?.id ?? null,
            panelUsername: opts.actor?.username ?? null,
          });
        } catch (e) {
          console.error("[credential-resync] snapshot failed", e);
        }
        const now = new Date().toISOString();
        const existing = db.select().from(configState).where(eq(configState.serverId, srv.id)).all();
        if (existing.length) {
          db.update(configState)
            .set({ configJson: rendered.json, appliedAt: now, status: "ok", lastError: null })
            .where(eq(configState.serverId, srv.id))
            .run();
        } else {
          db.insert(configState)
            .values({ serverId: srv.id, configJson: rendered.json, appliedAt: now, status: "ok", lastError: null })
            .run();
        }
        results.push({ serverId, ok: true, revision });
      } else {
        results.push({ serverId, ok: false, error: deploy.error });
      }
    } else {
      results.push({ serverId, ok: false, error: `不支持的服务器类型：${srv.type}` });
    }
    const entry = results[results.length - 1];
    const ok = entry.ok;
    const error = ok ? undefined : entry.error;
    const revision = ok ? entry.revision : undefined;
    recordAudit({
      actor: opts.actor,
      action: ok ? "config.credential-resync" : "config.credential-resync-failed",
      target: `server:${serverId}`,
      detail: ok
        ? `凭证变更（${opts.reason}）后已自动重新下发配置${revision ? `，快照 r${revision}` : ""}`
        : `凭证变更（${opts.reason}）后重新下发失败：${error ?? "未知错误"}`,
      ip: opts.ip ?? null,
    });
  }
  return { serverIds: [...new Set(serverIds)], results, allOk: results.every((r) => r.ok) };
}
