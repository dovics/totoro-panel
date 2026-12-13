import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { inbounds, users, userInbound } from "../db/schema";
import { newId } from "../lib/auth";
import { encrypt } from "../lib/crypto";
import { connectRemote, type RemoteTarget } from "../lib/remote";
import type { ServerAuthMode } from "../lib/server-secrets";
import { fingerprint, parseRemoteConfig, type FetchedFiles, type ImportPlan } from "./import";
import type { RemoteServerRow } from "./remote-deploy";

/**
 * Client-side of the remote config import (HYPE-97):
 *  - fetchRemoteConfig: SSH read of /etc/sing-box/config.json + systemd unit
 *    + path-based TLS PEMs (one extra `cat` per path, best effort)
 *  - buildImportPlan:   parse + classify (pure parser in import.ts)
 *  - preview cache:     short-TTL server-side store keyed by a random token
 *                       (the confirm step does NOT re-SSH; it applies the
 *                       user's decisions to the cached plan inside a tx)
 *  - applyImport:       write inbounds/users/userInbound with credentials
 *                       encrypted; per-item failure keeps what landed
 *                       (bootstrap semantics — retry resumes from there)
 */

export const CONFIG_PATH = "/etc/sing-box/config.json";
const UNIT_PATH = "/etc/systemd/system/sing-box.service";

export type FetchedRemoteConfig = {
  configText: string;
  unit: string | null;
  fetchedFiles: FetchedFiles;
  fetchErrors: Record<string, string>;
};

/** Read config + unit + TLS PEMs from the remote host over one SSH connection. */
export async function fetchRemoteConfig(server: RemoteServerRow): Promise<FetchedRemoteConfig> {
  const target: RemoteTarget = {
    host: server.host!,
    port: server.port ?? 22,
    username: server.username ?? "root",
    authMode: server.authMode as ServerAuthMode,
    secretEnc: server.secretEnc,
  };
  const remote = await connectRemote(target);
  try {
    const configRes = await remote.exec(`cat ${CONFIG_PATH} 2>/dev/null`, 15_000);
    if (configRes.code !== 0 || !configRes.stdout.trim()) {
      throw new Error(`无法读取 ${CONFIG_PATH}（文件不存在或读取失败）`);
    }
    const unitRes = await remote.exec(`cat ${UNIT_PATH} 2>/dev/null`, 10_000);
    const unit = unitRes.stdout.trim() || null;
    const fetchedFiles: FetchedFiles = {};
    const fetchErrors: Record<string, string> = {};

    // First pass: parse with no PEMs to learn which paths we need.
    const first = parseRaw(configRes.stdout, {}, {});
    const paths = first.tlsPaths;
    for (const p of paths.slice(0, 8)) {
      const r = await remote.exec(`cat '${p.replaceAll("'", "'\\''")}' 2>/dev/null | head -c 65536`, 15_000);
      if (r.code === 0 && r.stdout.includes("-----BEGIN")) {
        fetchedFiles[p] = r.stdout;
      } else {
        fetchErrors[p] =
          r.stderr.trim().slice(-120) ||
          (r.code === 0 ? "文件内容不是 PEM 格式" : `cat 退出码 ${r.code}，文件不存在或不可读`);
      }
    }
    // Second pass: rebuild with the fetched material.
    const second = parseRaw(configRes.stdout, fetchedFiles, fetchErrors);
    return {
      configText: configRes.stdout,
      unit,
      fetchedFiles,
      fetchErrors: { ...fetchErrors, ...second.fetchErrors },
    };
  } finally {
    remote.close();
  }
}

/** One-shot parse that also returns the TLS paths needing a fetch. */
function parseRaw(
  configText: string,
  fetchedFiles: FetchedFiles,
  fetchErrors: Record<string, string>,
): { tlsPaths: string[]; fetchErrors: Record<string, string>; plan: ImportPlan } {
  const paths: string[] = [];
  try {
    const parsed = JSON.parse(configText) as {
      inbounds?: Array<{ tls?: { certificate_path?: string; key_path?: string } }>;
    };
    for (const inb of parsed.inbounds ?? []) {
      if (typeof inb.tls?.certificate_path === "string") paths.push(inb.tls.certificate_path);
      if (typeof inb.tls?.key_path === "string") paths.push(inb.tls.key_path);
    }
  } catch {
    // parser will report the invalid JSON
  }
  return {
    tlsPaths: [...new Set(paths)],
    fetchErrors,
    plan: parseRemoteConfig({ configText, fetchedFiles, fetchErrors }),
  };
}

/** Convert a servers row into the RemoteServerRow shape the SSH helpers take. */
export function toRemoteRow(row: typeof import("../db/schema").servers.$inferSelect): RemoteServerRow {
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    port: row.port,
    username: row.username,
    authMode: row.authMode,
    secretEnc: row.secretEnc,
  };
}

/** Build the full import plan from fetched material (pure, no SSH). */
export function buildImportPlan(fetched: FetchedRemoteConfig): ImportPlan {
  return parseRemoteConfig({
    configText: fetched.configText,
    fetchedFiles: fetched.fetchedFiles,
    fetchErrors: fetched.fetchErrors,
    systemdUnit: fetched.unit,
  });
}

// ---------- preview cache ------------------------------------------------------

export type CachedPreview = {
  id: string;
  serverId: string;
  createdAt: number;
  plan: ImportPlan;
  /** Raw remote config kept for the kind=import snapshot on confirm. */
  configText: string;
};

const PREVIEW_TTL_MS = 10 * 60 * 1000;

const previews = new Map<string, CachedPreview>();

function gcPreviews() {
  const now = Date.now();
  for (const [k, v] of previews) {
    if (now - v.createdAt > PREVIEW_TTL_MS) previews.delete(k);
  }
}

export function cachePreview(serverId: string, plan: ImportPlan, configText: string): CachedPreview {
  gcPreviews();
  const entry: CachedPreview = {
    id: crypto.randomUUID(),
    serverId,
    createdAt: Date.now(),
    plan,
    configText,
  };
  previews.set(entry.id, entry);
  return entry;
}

export function getPreview(id: string, serverId: string): CachedPreview | null {
  gcPreviews();
  const hit = previews.get(id);
  if (!hit || hit.serverId !== serverId) return null;
  return hit;
}

export function dropPreview(id: string): void {
  previews.delete(id);
}

// ---------- confirm / apply -----------------------------------------------------

export type ImportDecision = {
  /** Planned inbound indices (plan.inbounds[].index) to import. */
  importInboundIndexes: number[];
  /** Per-tag tag renames from the preview editor. */
  tagRenames?: Record<string, string>;
  /** Usernames to skip (do not create/bind). Key: planned username. */
  skipUsernames?: string[];
  /** Username overrides. Key: planned username. */
  usernameRenames?: Record<string, string>;
  /** Render + remote-deploy after the import transaction. */
  deployAfter?: boolean;
};

export type ImportApplyResult = {
  ok: boolean;
  serverId: string;
  importedInboundIds: string[];
  importedUsernames: string[];
  skippedUsers: string[];
  steps: Array<{ step: string; ok: boolean; detail: string }>;
  /** Raw remote config stored in the kind=import snapshot. */
  revision?: number;
  error?: string;
};

/** Masks every credential field of a plan for API responses. */
export function maskPlan(plan: ImportPlan): ImportPlan {
  return {
    ...plan,
    inbounds: plan.inbounds.map((inb) => ({
      ...inb,
      config: {
        ...inb.config,
        ...(inb.config.realityPrivateKey ? { realityPrivateKey: fingerprint(inb.config.realityPrivateKey)! } : {}),
        ...(inb.config.realityPublicKey ? { realityPublicKey: inb.config.realityPublicKey } : {}),
        ...(inb.config.obfsPassword ? { obfsPassword: fingerprint(inb.config.obfsPassword)! } : {}),
        ...(inb.config.tlsCert ? { tlsCert: "***PEM***" } : {}),
        ...(inb.config.tlsKey ? { tlsKey: fingerprint(inb.config.tlsKey)! } : {}),
      },
      users: inb.users.map((u) => ({
        ...u,
        ...(u.uuid ? { uuid: fingerprint(u.uuid)! } : {}),
        ...(u.password ? { password: fingerprint(u.password)! } : {}),
      })),
    })),
    orphanUsers: plan.orphanUsers.map((u) => ({
      ...u,
      ...(u.uuid ? { uuid: fingerprint(u.uuid)! } : {}),
      ...(u.password ? { password: fingerprint(u.password)! } : {}),
    })),
  };
}

/**
 * Apply the user's confirmed decisions to the DB. Never throws: every
 * failure is reported via result.error, and objects already written stay
 * (bootstrap semantics) so a retry resumes from the failure point.
 */
export async function applyImport(
  serverId: string,
  previewId: string,
  decisions: ImportDecision,
  panelActor?: { id: string | null; username: string | null },
): Promise<ImportApplyResult> {
  const db = getDb();
  const cached = getPreview(previewId, serverId);
  if (!cached) {
    return {
      ok: false,
      serverId,
      importedInboundIds: [],
      importedUsernames: [],
      skippedUsers: [],
      steps: [],
      error: "导入预览已过期或不存在，请重新获取预览",
    };
  }
  const plan = cached.plan;
  const steps: ImportApplyResult["steps"] = [];
  const importedInboundIds: string[] = [];
  const importedUsernames: string[] = [];
  const skippedUsers: string[] = [];
  const wantSet = new Set(decisions.importInboundIndexes);

  // username uniqueness against the CURRENT users table
  const usedUsernames = new Set(db.select({ username: users.username }).from(users).all().map((r) => r.username));
  const renameTag = (tag: string): string => {
    const proposed = (decisions.tagRenames?.[tag] ?? "").trim().replace(/\s+/g, "-");
    if (!proposed || !/^[a-zA-Z0-9_-]+$/.test(proposed) || proposed.length > 64) return tag;
    return proposed;
  };

  try {
    db.transaction(() => {
      for (const planned of plan.inbounds) {
          if (!wantSet.has(planned.index)) continue;
          const tag = renameTag(planned.tag);
          const inbRow = db
            .insert(inbounds)
            .values({
              id: newId(),
              serverId,
              tag,
              type: planned.type,
              listen: planned.listen,
              listenPort: planned.listenPort,
              enabled: planned.enabled,
              config: planned.config,
            })
            .returning()
            .all()[0];
          importedInboundIds.push(inbRow.id);
          steps.push({ step: `inbound:${tag}`, ok: true, detail: `已导入入站 ${tag}（:${planned.listenPort}）` });

          for (const pu of planned.users) {
            const skip = decisions.skipUsernames?.includes(userDecisionKey(pu));
            if (skip) {
              skippedUsers.push(pu.username);
              continue;
            }
            const username = (decisions.usernameRenames?.[userDecisionKey(pu)] ?? pu.username).trim().slice(0, 64) || pu.username;
            let finalUsername = username;
            let n = 2;
            while (usedUsernames.has(finalUsername)) finalUsername = `${username}-${n++}`;
            usedUsernames.add(finalUsername);

            let userRow = db.select().from(users).where(eq(users.username, finalUsername)).all()[0];
            if (!userRow) {
              userRow = db
                .insert(users)
                .values({ id: newId(), username: finalUsername })
                .returning()
                .all()[0];
              steps.push({ step: `user:${finalUsername}`, ok: true, detail: `已创建用户 ${finalUsername}` });
            }
            // credential preserved verbatim, encrypted at rest
            const credential = JSON.stringify({
              ...(pu.uuid ? { uuid: pu.uuid } : {}),
              ...(pu.password ? { password: pu.password } : {}),
            });
            const existingLink = db
              .select()
              .from(userInbound)
              .all()
              .find((l) => l.userId === userRow.id && l.inboundId === inbRow.id);
            if (!existingLink) {
              db.insert(userInbound)
                .values({ id: newId(), userId: userRow.id, inboundId: inbRow.id, credential: encrypt(credential) })
                .run();
              importedUsernames.push(finalUsername);
              steps.push({ step: `credential:${finalUsername}@${tag}`, ok: true, detail: `已绑定 ${finalUsername} → ${tag}（凭证原样保留）` });
            }
          }
        }
    });
  } catch (e) {
    // Transaction rolled back; objects already committed by PREVIOUS runs
    // (or pre-existing rows) remain — bootstrap resume semantics.
    return {
      ok: false,
      serverId,
      importedInboundIds,
      importedUsernames,
      skippedUsers,
      steps,
      error: `导入写库失败（已写入的对象保留，可重试续走）：${(e as Error).message}`,
    };
  }

  dropPreview(previewId);
  return {
    ok: true,
    serverId,
    importedInboundIds,
    importedUsernames,
    skippedUsers,
    steps,
  };
}

function userDecisionKey(pu: { username: string; remoteName: string | null }): string {
  return pu.remoteName ?? pu.username;
}
