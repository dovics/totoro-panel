import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { getDb } from "../db";
import { configState } from "../db/schema";
import { eq } from "drizzle-orm";
import {
  getLocalEgress,
  saveLocalEgress,
  mergeLocalEgress,
  localEgressUpdate,
  egressAuditSummary,
  type LocalEgressConfig,
} from "../lib/egress";
import { resolveEgressChain, egressPortConflict, LOCAL_SERVER_ID } from "../singbox/egress";
import { applyLocal } from "../singbox/apply";
import { statusLocal, startLocal, stopLocal } from "../singbox/supervisor";
import { localEgressStartInfo } from "../lib/local-egress-autostart";
import { actorFrom, recordAudit } from "../lib/audit";
import { clashGet } from "../lib/clash-client";
import { ingestConnections, liveSnapshot } from "../lib/live";
import { isLoopbackListenHost } from "../lib/local-egress-autostart";
import type { ClashConnectionsReply } from "../lib/live";

/**
 * Local mixed egress API (HYPE-96).
 *
 *   GET  /api/local-egress            current settings (password masked)
 *   PUT  /api/local-egress            merge settings + apply through the
 *                                    standard local pipeline (render →
 *                                    check → atomic write → restart → snapshot)
 *   GET  /api/local-egress/status     { enabled, running, pid, port, lastError }
 *   POST /api/local-egress/start|stop supervisor lifecycle for the local instance
 *
 * Auth: the /api/* session guard in index.ts covers all of these. Every
 * write lands in the audit trail as local-egress.update WITHOUT the
 * password (only "auth=on/off").
 */

/** Settings as exposed to the UI: auth.password is masked, never returned. */
function publicEgress(cfg: LocalEgressConfig) {
  return {
    ...cfg,
    auth: {
      username: cfg.auth.username,
      hasPassword: !!(cfg.auth.username || cfg.auth.password),
    },
  };
}

/** The egress-mixed listen host/port of the last applied config, if any. */
function parseAppliedListenPort(configJson: unknown): number | null {
  try {
    const cfg = JSON.parse(String(configJson ?? ""));
    const mixed = (cfg.inbounds ?? []).find((i: { tag?: string }) => i.tag === "egress-mixed");
    return mixed?.listen_port ?? null;
  } catch {
    return null;
  }
}
function parseAppliedListenHost(configJson: unknown): string | null {
  try {
    const cfg = JSON.parse(String(configJson ?? ""));
    const mixed = (cfg.inbounds ?? []).find((i: { tag?: string }) => i.tag === "egress-mixed");
    return mixed?.listen ?? null;
  } catch {
    return null;
  }
}

export function localEgressRoutes() {
  const routes = new Hono();

  routes.get("/local-egress", (c) => {
    return c.json(publicEgress(getLocalEgress()));
  });

  routes.put("/local-egress", zValidator("json", localEgressUpdate), async (c) => {
    const body = c.req.valid("json");
    const db = getDb();
    const actor = actorFrom(c);
    const ip = c.req.header("x-forwarded-for") ?? null;
    const current = getLocalEgress();
    const next = mergeLocalEgress(body, current);
    saveLocalEgress(next);
    recordAudit({
      actor,
      action: "local-egress.update",
      target: "local-egress",
      detail: `${egressAuditSummary(next)}（原：${egressAuditSummary(current)}）`,
      ip,
    });

    if (!body.enabled) {
      // settings-only save: also persist the disabled state into the config
      // by re-applying, so the running instance drops the mixed inbound.
      const applied = await applyLocal(LOCAL_SERVER_ID, {
        kind: "apply",
        summary: "本机代理设置更新（关闭）",
        actor,
      });
      return c.json({
        ok: applied.ok,
        warnings: applied.ok ? applied.warnings : applied.warnings ?? [],
        error: applied.ok ? undefined : applied.error,
        stage: applied.ok ? undefined : applied.stage,
        egress: publicEgress(next),
      });
    }

    const conflict = await egressPortConflict(next, {
      running: statusLocal(LOCAL_SERVER_ID).running,
      appliedPort: parseAppliedListenPort(db.select().from(configState).where(eq(configState.serverId, LOCAL_SERVER_ID)).all()[0]?.configJson),
      appliedHost: parseAppliedListenHost(db.select().from(configState).where(eq(configState.serverId, LOCAL_SERVER_ID)).all()[0]?.configJson),
    });
    if (conflict) {
      recordAudit({
        actor,
        action: "local-egress.update",
        target: "local-egress",
        detail: `应用失败：${conflict}`,
        ip,
      });
      return c.json(
        {
          ok: false,
          error: conflict,
          egress: publicEgress(next),
        },
        422,
      );
    }

    const chain = resolveEgressChain(next);
    const applied = await applyLocal(LOCAL_SERVER_ID, {
      kind: "apply",
      summary: "本机代理设置更新",
      actor,
    });
    if (!applied.ok) {
      recordAudit({
        actor,
        action: "local-egress.update",
        target: "local-egress",
        detail: `应用失败（${applied.stage}）：${applied.error}`,
        ip,
      });
      return c.json(
        {
          ok: false,
          stage: applied.stage,
          error: applied.error,
          warnings: applied.warnings ?? [],
          egress: publicEgress(next),
        },
        422,
      );
    }
    if (!chain.ok) {
      // degrade warning was already attached by the renderer; make it loud
      recordAudit({
        actor,
        action: "local-egress.update",
        target: "local-egress",
        detail: `链路目标不可用，出口降级为 direct：${chain.reason}`,
        ip,
      });
    }
    // HYPE-112 guardrail parity: a manual save that would expose an
    // unauthenticated proxy beyond loopback must also warn (the auto-start
    // path refuses it outright).
    if (
      !isLoopbackListenHost(next.listenHost) &&
      !(next.auth.username || next.auth.password)
    ) {
      recordAudit({
        actor,
        action: "local-egress.update",
        target: "local-egress",
        detail: `警告：监听 ${next.listenHost}:${next.port} 为非回环地址且未设置认证，面板重启后将拒绝自动拉起（HYPE-112 护栏）`,
        ip,
      });
    }
    return c.json({
      ok: true,
      warnings: applied.warnings,
      revision: applied.revision,
      degraded: !chain.ok ? chain.reason : undefined,
      egress: publicEgress(next),
    });
  });

  routes.get("/local-egress/status", async (c) => {
    const db = getDb();
    const cfg = getLocalEgress();
    const sup = statusLocal(LOCAL_SERVER_ID);
    const [state] = db
      .select()
      .from(configState)
      .where(eq(configState.serverId, LOCAL_SERVER_ID))
      .all();
    // Degradation signal for the UI (HYPE-99 fix #4): when egress is enabled
    // but the chain is unusable (live resolution) or the last applied config
    // carries a direct-only EGRESS selector, scripts pointing at the mixed
    // port silently exit directly — the dashboard must say so loudly.
    let degraded: string | null = null;
    if (cfg.enabled) {
      if (cfg.chainServerId) {
        const r = resolveEgressChain(cfg);
        if (!r.ok) degraded = r.reason;
      } else {
        degraded = "未选择链路目标（服务器/节点）";
      }
      if (!degraded) {
        try {
          const applied = JSON.parse(String(state?.configJson ?? ""));
          const hasMixed = (applied.inbounds ?? []).some((i: { tag?: string }) => i.tag === "egress-mixed");
          const selector = (applied.outbounds ?? []).find((o: { tag?: string }) => o.tag === "EGRESS");
          if (
            hasMixed &&
            selector &&
            Array.isArray(selector.outbounds) &&
            selector.outbounds.length === 1 &&
            selector.outbounds[0] === "direct"
          ) {
            degraded = "当前生效配置的 EGRESS 出口已降级为 direct";
          }
        } catch {
          /* no applied config yet */
        }
      }
    }
    const localStartInfo = localEgressStartInfo();
  return c.json({
      enabled: cfg.enabled,
      autoStart: cfg.autoStart !== false,
      port: cfg.port,
      listenHost: cfg.listenHost,
      running: sup.running,
      pid: sup.pid ?? null,
      startedAt: sup.startedAt ?? null,
      lastError: sup.lastError ?? state?.lastError ?? null,
      applyStatus: state?.status ?? null,
      appliedAt: state?.appliedAt ?? null,
      degraded,
      // HYPE-112: how this run came up + boot-resume outcome for the card.
      startedBy: sup.startedBy ?? localStartInfo.startedBy,
      resumeError: localStartInfo.resumeError,
      chain: cfg.chainServerId
        ? (() => {
            const r = resolveEgressChain(cfg);
            return r.ok
              ? { ok: true as const, tag: (r.outbound as { tag?: string }).tag ?? "" }
              : { ok: false as const, reason: r.reason };
          })()
        : null,
    });
  });

/** A snapshot older than this is stale — the instance is down or just restarted. */
const LOCAL_FRESH_MS = 30_000;

/**
 * Live data + status for the dashboard's local-proxy card (HYPE-104):
 * the supervisor state from /api/local-egress/status joined with the
 * local instance's Clash API /connections snapshot. The snapshot is
 * pulled inline (no background poller) from the loopback Clash API —
 * tunnelSocket has a direct branch for local servers — so a stopped
 * instance simply yields live:null instead of an error.
 */
routes.get("/local-live", async (c) => {
  const db = getDb();
  const cfg = getLocalEgress();
  const sup = statusLocal(LOCAL_SERVER_ID);
  const [state] = db
    .select()
    .from(configState)
    .where(eq(configState.serverId, LOCAL_SERVER_ID))
    .all();
  if (sup.running) {
    try {
      const reply = await clashGet<ClashConnectionsReply>(LOCAL_SERVER_ID, "/connections", 2_500);
      ingestConnections(LOCAL_SERVER_ID, reply);
    } catch {
      /* unreachable: fall back to whatever snapshot exists (may be stale) */
    }
  }
  const snap = liveSnapshot(LOCAL_SERVER_ID);
  const fresh =
    !!snap && Date.now() - new Date(snap.fetchedAt).getTime() < LOCAL_FRESH_MS;
  const startInfo = localEgressStartInfo();
  return c.json({
    status: {
      enabled: cfg.enabled,
      autoStart: cfg.autoStart !== false,
      port: cfg.port,
      listenHost: cfg.listenHost,
      running: sup.running,
      pid: sup.pid ?? null,
      startedAt: sup.startedAt ?? null,
      lastError: sup.lastError ?? state?.lastError ?? null,
      applyStatus: state?.status ?? null,
      appliedAt: state?.appliedAt ?? null,
      startedBy: sup.startedBy ?? startInfo.startedBy,
      resumeError: startInfo.resumeError,
      chain: cfg.chainServerId
        ? (() => {
            const r = resolveEgressChain(cfg);
            return r.ok
              ? { ok: true as const, tag: (r.outbound as { tag?: string }).tag ?? "" }
              : { ok: false as const, reason: r.reason };
          })()
        : null,
    },
    live: fresh
      ? {
          fetchedAt: snap.fetchedAt,
          upBps: snap.upBps,
          downBps: snap.downBps,
          activeConns: snap.connections.length,
          onlineDevices: snap.devices.filter((d) => d.online).length,
        }
      : null,
  });
});

  routes.post("/local-egress/start", async (c) => {
    const r = await startLocal(LOCAL_SERVER_ID);
    recordAudit({
      actor: actorFrom(c),
      action: "local-egress.start",
      target: "local-egress",
      detail: r.ok ? "本机 sing-box 已启动" : `启动失败：${r.error ?? "未知错误"}`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return r.ok ? c.json(r) : c.json(r, 500);
  });

  routes.post("/local-egress/stop", (c) => {
    const r = stopLocal(LOCAL_SERVER_ID);
    recordAudit({
      actor: actorFrom(c),
      action: "local-egress.stop",
      target: "local-egress",
      detail: "本机 sing-box 已停止",
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return c.json(r);
  });

  return routes;
}
