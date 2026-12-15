import { mkdirSync, renameSync, writeFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { renderConfig, type RenderResult } from "./render";
import { V2RAY_API_PORT } from "./remote-deploy";
import { getDb } from "../db";
import { servers, inbounds, users, userInbound, configState } from "../db/schema";
import { eq } from "drizzle-orm";
import { singBoxBin } from "./binary";
import { isV2rayNotIncludedError, stripV2rayApi, V2RAY_DOWNGRADE_WARNING } from "./stats-mode";
import { snapshotRevision, type RevisionKind } from "./revisions";
import type { AuditActor } from "../lib/audit";
import { getLocalEgress } from "../lib/egress";
import { resolveEgressChain } from "./egress";
import { isLocalInstanceId, LOCAL_SERVER_ID } from "../lib/local-instance";
import { getLogLevel, setLogLevel } from "../lib/logstore";
import type { Server } from "../db/schema";

/**
 * Log level for the local instance (HYPE-106): without a servers row the
 * level lives in the settings table (see lib/logstore.ts); servers rows
 * (SSH) keep their column. Kept here so singbox callers need no logstore
 * import; the apply pipeline's placeholder server reads it.
 */
export function localLogLevel(): string {
  return getLogLevel(LOCAL_SERVER_ID);
}

/** Persist the local instance's log level (settings-backed, see localLogLevel). */
export function setLocalLogLevel(level: string): void {
  setLogLevel(LOCAL_SERVER_ID, level);
}

/**
 * Apply pipeline: render -> sing-box check -> atomic write -> restart.
 * A failed check never touches disk or the running process.
 *
 * Stage 3: every successful apply also stores a full config revision
 * snapshot (encrypted at rest) BEFORE the new config takes effect.
 */

export type ApplyResult =
  | { ok: true; warnings: string[]; revision?: number }
  | { ok: false; stage: "render" | "check" | "write" | "restart"; error: string; warnings?: string[] };

export type ApplyOptions = {
  /** Restore a known-good JSON instead of rendering from DB (rollback path). */
  forcedConfig?: string;
  /** Snapshot kind: apply (default) | rollback | import. */
  kind?: RevisionKind;
  /** Snapshot summary line. */
  summary?: string;
  /** Acting panel admin for the snapshot attribution. */
  actor?: AuditActor;
};

/** Directory where rendered configs live (per server id). */
export function configDir(serverId: string): string {
  const base = process.env.TOTORO_CONFIG_DIR ?? "./data/configs";
  const dir = path.resolve(base, serverId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function renderForServer(
  serverId: string,
  opts: { v2rayApiPort?: number | null } = {},
): RenderResult {
  const db = getDb();
  // HYPE-106: the local instance has no servers row. A placeholder Server
  // shape (only logLevel/publicHost reach the renderer) keeps the render
  // pipeline identical to before the decoupling.
  const isLocal = isLocalInstanceId(serverId);
  const [server] = isLocal
    ? [{
        id: serverId,
        name: "本地 sing-box",
        // the renderer only reads logLevel/publicHost; type is irrelevant
        // for the local shape but must satisfy the Server union
        type: "local" as const,
        publicHost: "127.0.0.1",
        host: null,
        port: null,
        username: null,
        authMode: "ssh-config",
        secretEnc: null,
        secretFingerprint: null,
        notes: null,
        createdAt: "",
        updatedAt: "",
        lastTestAt: null,
        lastTestOk: null,
        lastTestMessage: null,
        logLevel: localLogLevel(),
      } as Server]
    : db.select().from(servers).where(eq(servers.id, serverId)).all();
  if (!server) throw new Error(`server ${serverId} not found`);
  const inbs = db.select().from(inbounds).where(eq(inbounds.serverId, serverId)).all();
  const usrs = db.select().from(users).all();
  const links = db
    .select()
    .from(userInbound)
    .all()
    .filter((l) => inbs.some((i) => i.id === l.inboundId));
  // Traffic accounting (stage 6): the local supervisor runs the panel's
  // own sing-box build (TOTORO_SINGBOX_BIN), which supports v2ray_api.
  // TOTORO_STATS_MODE=off opts out; applyLocal downgrades automatically
  // when the binary is an official release without the v2ray_api tag.
  const statsMode = (process.env.TOTORO_STATS_MODE ?? "v2ray").toLowerCase();
  const port =
    opts.v2rayApiPort !== undefined
      ? opts.v2rayApiPort
      : statsMode === "off"
        ? null
        : V2RAY_API_PORT;
  // Local mixed egress (HYPE-96): only the panel's own local instance gets
  // the mixed inbound + chain outbound; remote renders are unaffected.
  let egress;
  let egressChainOutbound: Record<string, unknown> | null = null;
  if (isLocalInstanceId(serverId)) {
    egress = getLocalEgress();
    if (egress.enabled) {
      const chain = resolveEgressChain(egress);
      egressChainOutbound = chain.ok ? chain.outbound : null;
    }
  }
  return renderConfig({
    server,
    inbounds: inbs,
    users: usrs,
    userInbound: links,
    v2rayApiPort: port,
    ...(egress ? { egress, egressChainOutbound } : {}),
  });
}

/**
 * Render the local instance config explicitly (HYPE-106). Same as
 * renderForServer(LOCAL_SERVER_ID) but named for intent: the local
 * namespace draws its inbounds/users from the DB and its identity from
 * LOCAL_SERVER_ID, never from a servers row.
 */
export function renderLocalSnapshot(): RenderResult {
  return renderForServer(LOCAL_SERVER_ID);
}

/** Run `sing-box check -c <file>` against a candidate config on disk. */
export async function checkConfigFile(file: string): Promise<{ ok: boolean; error?: string }> {
  const proc = Bun.spawn([singBoxBin(), "check", "-c", file], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  const msg = (err || out).trim();
  if (code === 0) return { ok: true };
  return { ok: false, error: msg || `sing-box check exited with ${code}` };
}

/**
 * Apply pipeline (local supervisor, stage 2+):
 *  1. render from DB (or use forcedConfig for rollback)
 *  2. write candidate to temp file in the same dir
 *  3. `sing-box check` the candidate
 *  4. atomically replace config.json
 *  5. restart the managed local sing-box process
 *  6. on success, snapshot the applied config as a revision
 * Any failure before step 4 leaves the previous config and process intact.
 */
export async function applyLocal(
  serverId: string,
  opts: ApplyOptions = {},
): Promise<ApplyResult> {
  let json: string;
  let warnings: string[];

  if (opts.forcedConfig !== undefined) {
    json = opts.forcedConfig;
    warnings = [];
  } else {
    try {
      const rendered = renderForServer(serverId);
      json = rendered.json;
      warnings = rendered.warnings;
    } catch (e) {
      await recordApply(serverId, "{}", "failed", (e as Error).message);
      return { ok: false, stage: "render", error: (e as Error).message };
    }
  }

  const dir = configDir(serverId);
  const finalPath = path.join(dir, "config.json");
  const tmpPath = path.join(dir, `config.tmp-${process.pid}-${Date.now()}`);
  writeFileSync(tmpPath, json, "utf8");

  let check = await checkConfigFile(tmpPath);
  if (!check.ok && isV2rayNotIncludedError(check.error)) {
    // Official-release binary without -tags with_v2ray_api: drop the stats
    // block and retry once (graceful degradation). Works for both the
    // rendered candidate and a forced rollback snapshot.
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    json = opts.forcedConfig !== undefined ? stripV2rayApi(json) : renderForServer(serverId, { v2rayApiPort: null }).json;
    if (opts.forcedConfig === undefined) warnings = [...warnings, V2RAY_DOWNGRADE_WARNING];
    writeFileSync(tmpPath, json, "utf8");
    check = await checkConfigFile(tmpPath);
  }
  if (!check.ok) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    await recordApply(serverId, json, "failed", check.error ?? "check failed");
    return { ok: false, stage: "check", error: check.error ?? "sing-box check 失败", warnings };
  }

  renameSync(tmpPath, finalPath);

  const { restartLocal } = await import("./supervisor");
  const up = await restartLocal(serverId);
  if (!up.ok) {
    return { ok: false, stage: "restart", error: up.error ?? "sing-box 重启失败", warnings };
  }

  // snapshot the applied config (kind/summary/actor describe why)
  let revision: number | undefined;
  try {
    revision = snapshotRevision({
      serverId,
      renderedJson: json,
      kind: opts.kind ?? "apply",
      summary: opts.summary ?? "生成并应用配置",
      panelUserId: opts.actor?.id ?? null,
      panelUsername: opts.actor?.username ?? null,
    });
  } catch (e) {
    console.error("[apply] snapshot failed", e);
  }

  await recordApply(serverId, json, "ok", null);
  return { ok: true, warnings, revision };
}

function recordApply(
  serverId: string,
  json: string,
  status: "ok" | "failed",
  lastError: string | null,
) {
  const db = getDb();
  const now = new Date().toISOString();
  const existing = db.select().from(configState).where(eq(configState.serverId, serverId)).all();
  if (existing.length) {
    db.update(configState)
      .set({ configJson: json, appliedAt: now, status, lastError })
      .where(eq(configState.serverId, serverId))
      .run();
  } else {
    db.insert(configState).values({ serverId, configJson: json, appliedAt: now, status, lastError }).run();
  }
}

/** Read the currently applied config, if any (for the UI's preview/last-known-good). */
export function currentConfig(serverId: string): string | null {
  const file = path.join(configDir(serverId), "config.json");
  if (!existsSync(file)) return null;
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}
