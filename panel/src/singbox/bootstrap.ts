import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { servers, inbounds, users, userInbound, configState, panelUsers } from "../db/schema";
import { newId } from "../lib/auth";
import { encrypt } from "../lib/crypto";
import { realityKeypair, randHex, randomUUID, randomPassword } from "../singbox/generate";
import { renderForServer, remoteDeploy, remoteInstall, type ExecOutput, type RemoteServerRow } from "../singbox/remote-deploy";
import { snapshotRevision } from "../singbox/revisions";
import { isLocalInstanceId } from "../lib/local-instance";

/**
 * Server bootstrap wizard (HYPE-94): one orchestration endpoint that turns a
 * freshly registered server into a working proxy exit — default inbounds
 * (VLESS+Reality + Hysteria2, secrets auto-generated), a default user bound
 * to all of them, then render + deploy so the service actually runs.
 *
 * Everything here is IDEMPOTENT: an existing inbound tag / username is
 * skipped (never rebuilt, never re-credentialed), a full deploy is skipped
 * when nothing changed, and the whole endpoint is safe to replay after a
 * partial failure — it resumes from wherever the previous run stopped.
 *
 * Steps return structured results in the `ExecOutput` style so the UI can
 * render per-step progress and the audit trail can carry every sub-step.
 * A deploy failure does NOT roll back the created inbounds/user: the next
 * bootstrap attempt (or a manual deploy) picks them up.
 */

export type Protocol = "vless" | "hysteria2";

export const DEFAULT_VLESS_PORT = 443;
export const DEFAULT_HY2_PORT = 36712;
export const DEFAULT_VLESS_SNI = "www.microsoft.com";
export const DEFAULT_HY2_MASQUERADE = "https://www.bing.com";

export type BootstrapStep = {
  step: string;
  ok: boolean;
  detail: string;
  /** Remote SSH command outputs (deploy steps only). */
  outputs?: ExecOutput[];
  /** sing-box config revision created by a successful deploy. */
  revision?: number;
};

export type BootstrapOptions = {
  /** Which default inbounds to ensure (default: both). */
  protocols?: Protocol[];
  vlessPort?: number;
  hy2Port?: number;
  /** Proxy user created and bound to every inbound (default: panel admin name). */
  adminUsername?: string;
  /** Render + deploy after the objects exist (default: true). */
  deployAfter?: boolean;
};

export type BootstrapResult = {
  ok: boolean;
  /** True when every step found its objects already in place and no deploy ran. */
  alreadyBootstrapped: boolean;
  serverId: string;
  steps: BootstrapStep[];
  /** Created/found default objects, for the wizard completion view. */
  inboundIds: string[];
  userId: string | null;
  username: string | null;
  /** Config revision created by a successful deploy (local or remote). */
  revision?: number;
  error?: string;
};

/** Default inbound tag for a protocol ("vless" -> "vless-reality"). */
export function defaultTag(protocol: Protocol): string {
  return protocol === "vless" ? "vless-reality" : "hysteria2";
}

export type BootstrapState = {
  serverId: string;
  hasInbounds: boolean;
  hasUsers: boolean;
  bootstrapped: boolean;
  protocols: { vless: boolean; hysteria2: boolean };
};

/** Inspect the server's current bootstrap state for the UI. */
export function bootstrapState(serverId: string): BootstrapState {
  const db = getDb();
  if (!isLocalInstanceId(serverId)) {
    const [server] = db.select().from(servers).where(eq(servers.id, serverId)).all();
    if (!server) throw new Error("服务器不存在");
  }
  const inbs = db.select().from(inbounds).where(eq(inbounds.serverId, serverId)).all();
  const links = db
    .select({ inboundId: userInbound.inboundId })
    .from(userInbound)
    .all()
    .filter((l) => inbs.some((i) => i.id === l.inboundId));
  const has = (t: Protocol) => inbs.some((i) => i.type === t);
  return {
    serverId,
    hasInbounds: inbs.length > 0,
    hasUsers: links.length > 0,
    bootstrapped: has("vless") && has("hysteria2") && links.length > 0,
    protocols: { vless: has("vless"), hysteria2: has("hysteria2") },
  };
}

/** Insert one default inbound if its tag is free; returns (existing) inbound id. */
async function ensureInbound(
  serverId: string,
  protocol: Protocol,
  port: number,
): Promise<{ id: string; created: boolean; tag: string }> {
  const db = getDb();
  const tag = defaultTag(protocol);
  const existing = db
    .select()
    .from(inbounds)
    .where(eq(inbounds.serverId, serverId))
    .all()
    .find((i) => i.tag === tag);
  if (existing) return { id: existing.id, created: false, tag };

  // Port collision with a differently-named inbound: fail with a clear
  // message instead of silently creating a misconfigured node.
  const all = db.select().from(inbounds).where(eq(inbounds.serverId, serverId)).all();
  if (all.some((i) => i.listenPort === port)) {
    throw new Error(`端口 ${port} 已被其他入站占用，无法创建默认节点 ${tag}`);
  }

  let config: Record<string, unknown>;
  if (protocol === "vless") {
    const kp = await realityKeypair();
    const shortId = await randHex(8);
    config = {
      serverName: DEFAULT_VLESS_SNI,
      realityPrivateKey: kp.privateKey,
      realityPublicKey: kp.publicKey,
      shortIds: [shortId],
    };
  } else {
    const { generateCertificates } = await import("../lib/tls");
    const host = DEFAULT_HY2_MASQUERADE.replace(/^https?:\/\//, "").split("/")[0] || "www.bing.com";
    const pair = await generateCertificates(host);
    config = {
      masquerade: DEFAULT_HY2_MASQUERADE,
      obfsPassword: await randHex(16),
      tlsCert: pair.cert,
      tlsKey: pair.key,
    };
  }
  const [row] = await getDb()
    .insert(inbounds)
    .values({
      id: newId(),
      serverId,
      tag,
      type: protocol,
      listen: "::",
      listenPort: port,
      enabled: true,
      config,
    })
    .returning();
  return { id: row.id, created: true, tag };
}

/** Create the default proxy user if the username is free; returns its id. */
async function ensureUser(username: string): Promise<{ id: string; created: boolean }> {
  const db = getDb();
  const [existing] = db.select().from(users).where(eq(users.username, username)).all();
  if (existing) return { id: existing.id, created: false };
  const [row] = await db
    .insert(users)
    .values({ id: newId(), username })
    .returning();
  return { id: row.id, created: true };
}

/** Bind a user to an inbound when the membership is missing; generates credentials. */
async function ensureMembership(userId: string, inboundId: string, type: Protocol): Promise<boolean> {
  const db = getDb();
  const link = db
    .select()
    .from(userInbound)
    .where(eq(userInbound.userId, userId))
    .all()
    .find((l) => l.inboundId === inboundId);
  if (link) return false;
  const credential =
    type === "vless" ? { uuid: randomUUID() } : { password: randomPassword() };
  db.insert(userInbound)
    .values({
      id: newId(),
      userId,
      inboundId,
      credential: encrypt(JSON.stringify(credential)),
    })
    .run();
  return true;
}

function toRemoteRow(row: typeof servers.$inferSelect): RemoteServerRow {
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

/**
 * Run the bootstrap sequence for one server. Throws nothing — every failure
 * is reported through `result.ok=false` + `result.error`, with the steps
 * completed so far intact (they are deliberately not rolled back).
 */
export async function bootstrapServer(
  serverId: string,
  opts: BootstrapOptions = {},
  onStep?: (step: BootstrapStep) => void,
): Promise<BootstrapResult> {
  const db = getDb();
  // HYPE-106: bootstrapping "local" manages the panel instance's namespace
  // (inbounds live under server_id='local'); no servers row is needed.
  const [server] = isLocalInstanceId(serverId)
    ? [{ id: serverId, name: "本地 sing-box", type: "ssh" } as typeof servers.$inferSelect]
    : db.select().from(servers).where(eq(servers.id, serverId)).all();
  if (!server) throw new Error("服务器不存在");

  const protocols: Protocol[] =
    opts.protocols && opts.protocols.length ? opts.protocols : ["vless", "hysteria2"];
  const vlessPort = opts.vlessPort ?? DEFAULT_VLESS_PORT;
  const hy2Port = opts.hy2Port ?? DEFAULT_HY2_PORT;
  const username =
    opts.adminUsername && opts.adminUsername.trim()
      ? opts.adminUsername.trim().slice(0, 64)
      : defaultUsername();
  const deployAfter = opts.deployAfter !== false;

  const steps: BootstrapStep[] = [];
  const inboundIds: string[] = [];
  let userId: string | null = null;
  let createdSomething = false;
  const push = (step: BootstrapStep) => {
    steps.push(step);
    onStep?.(step);
  };

  // --- 1. default inbounds ---------------------------------------------
  for (const protocol of protocols) {
    const port = protocol === "vless" ? vlessPort : hy2Port;
    try {
      const r = await ensureInbound(serverId, protocol, port);
      inboundIds.push(r.id);
      createdSomething = createdSomething || r.created;
      push({
        step: `inbound:${protocol}`,
        ok: true,
        detail: r.created ? `已创建入站 ${r.tag}（:${port}，密钥/证书自动生成）` : `入站 ${r.tag} 已存在，跳过`,
      });
    } catch (e) {
      push({ step: `inbound:${protocol}`, ok: false, detail: (e as Error).message });
      return {
        ok: false,
        alreadyBootstrapped: false,
        serverId,
        steps,
        inboundIds,
        userId,
        username,
        error: (e as Error).message,
      };
    }
  }

  // --- 2. default user + memberships ------------------------------------
  try {
    const u = await ensureUser(username);
    userId = u.id;
    createdSomething = createdSomething || u.created;
    let bound = 0;
    for (const inboundId of inboundIds) {
      const inb = db.select().from(inbounds).where(eq(inbounds.id, inboundId)).all()[0];
      if (inb && (await ensureMembership(u.id, inboundId, inb.type as Protocol))) bound++;
    }
    push({
      step: "user",
      ok: true,
      detail: u.created
        ? `已创建用户 ${username}（${bound > 0 ? `新建 ${bound} 份凭证` : "凭证已存在"}）`
        : `用户 ${username} 已存在，跳过（不覆盖既有凭证）`,
    });
  } catch (e) {
    push({ step: "user", ok: false, detail: (e as Error).message });
    return {
      ok: false,
      alreadyBootstrapped: false,
      serverId,
      steps,
      inboundIds,
      userId,
      username,
      error: (e as Error).message,
    };
  }

  // --- 3. render + deploy (local pipeline for type=local) ---------------
  if (!deployAfter) {
    push({ step: "deploy", ok: true, detail: "按设置跳过部署（稍后可手动部署）" });
    return {
      ok: true,
      alreadyBootstrapped: !createdSomething,
      serverId,
      steps,
      inboundIds,
      userId,
      username,
    };
  }

  // HYPE-106: a "local" bootstrap targets the panel instance's namespace
  // (apply through the local supervisor); real servers deploy over SSH.
  if (isLocalInstanceId(serverId) || server.type === "local") {
    try {
      const r = await applyLocalStep(serverId);
      push(r);
      if (!r.ok) {
        return {
          ok: false,
          alreadyBootstrapped: false,
          serverId,
          steps,
          inboundIds,
          userId,
          username,
          error: r.detail,
        };
      }
      return {
        ok: true,
        alreadyBootstrapped: !createdSomething && !r.deployed,
        serverId,
        steps,
        inboundIds,
        userId,
        username,
        revision: r.revision,
      };
    } catch (e) {
      const step: BootstrapStep = { step: "deploy", ok: false, detail: (e as Error).message };
      push(step);
      return {
        ok: false,
        alreadyBootstrapped: false,
        serverId,
        steps,
        inboundIds,
        userId,
        username,
        error: (e as Error).message,
      };
    }
  }

  // SSH server: install (idempotent) then deploy the rendered config.
  try {
    renderForServer(serverId); // fail fast before touching the remote host
  } catch (e) {
    const step: BootstrapStep = { step: "deploy", ok: false, detail: `配置渲染失败：${(e as Error).message}` };
    push(step);
    return {
      ok: false,
      alreadyBootstrapped: false,
      serverId,
      steps,
      inboundIds,
      userId,
      username,
      error: step.detail,
    };
  }

  const row = toRemoteRow(server);
  try {
    const install = await remoteInstall(row);
    push({
      step: "install",
      ok: true,
      detail: `sing-box ${install.version} 就绪${install.v2raySupported ? "" : "（官方构建，无用户级流量统计）"}`,
      outputs: install.outputs,
    });
  } catch (e) {
    const step: BootstrapStep = {
      step: "install",
      ok: false,
      detail: `sing-box 安装失败：${(e as Error).message}`,
    };
    push(step);
    return {
      ok: false,
      alreadyBootstrapped: false,
      serverId,
      steps,
      inboundIds,
      userId,
      username,
      error: step.detail,
    };
  }

  const deploy = await remoteDeploy(row);
  if (!deploy.ok) {
    const step: BootstrapStep = {
      step: "deploy",
      ok: false,
      detail: `远程部署失败（${deploy.stage}）：${deploy.error.slice(-500)}`,
    };
    push(step);
    return {
      ok: false,
      alreadyBootstrapped: false,
      serverId,
      steps,
      inboundIds,
      userId,
      username,
      error: step.detail,
    };
  }

  // Mirror the remote-apply route's bookkeeping: revision snapshot +
  // config_state so revisions/rollback and the UI treat this like any deploy.
  let revision: number | undefined;
  try {
    const rendered = renderForServer(serverId);
    revision = snapshotRevision({
      serverId,
      renderedJson: rendered.json,
      kind: "apply",
      summary: "接入向导：初始化并远程部署",
    });
  } catch (e) {
    console.error("[bootstrap] snapshot failed", e);
  }
  try {
    const rendered = renderForServer(serverId);
    const now = new Date().toISOString();
    const existing = db.select().from(configState).where(eq(configState.serverId, serverId)).all();
    if (existing.length) {
      db.update(configState)
        .set({ configJson: rendered.json, appliedAt: now, status: "ok", lastError: null })
        .where(eq(configState.serverId, serverId))
        .run();
    } else {
      db.insert(configState)
        .values({ serverId, configJson: rendered.json, appliedAt: now, status: "ok", lastError: null })
        .run();
    }
  } catch (e) {
    console.error("[bootstrap] config_state update failed", e);
  }

  push({
    step: "deploy",
    ok: true,
    detail: `配置已部署到服务器并生效${revision ? `（快照 r${revision}）` : ""}${
      deploy.warnings.length ? `，警告：${deploy.warnings.join("；")}` : ""
    }`,
  });
  return {
    ok: true,
    alreadyBootstrapped: !createdSomething,
    serverId,
    steps,
    inboundIds,
    userId,
    username,
    revision,
  };
}

/** Local-server deploy step (applyLocal wraps render/check/write/restart). */
async function applyLocalStep(serverId: string): Promise<BootstrapStep & { deployed?: boolean; revision?: number }> {
  const { applyLocal } = await import("../singbox/apply");
  const r = await applyLocal(serverId, { kind: "apply", summary: "接入向导：初始化并应用配置" });
  if (!r.ok) {
    return { step: "deploy", ok: false, detail: `本地应用失败（${r.stage}）：${r.error}` };
  }
  return {
    step: "deploy",
    ok: true,
    detail: `本地配置已应用${r.revision ? `（快照 r${r.revision}）` : ""}${
      r.warnings.length ? `，警告：${r.warnings.join("；")}` : ""
    }`,
    deployed: true,
    revision: r.revision,
  };
}

/** Panel admin name to prefill/skip as the default proxy user. */
function defaultUsername(): string {
  try {
    const [admin] = getDb().select().from(panelUsers).all();
    return admin?.username ?? "admin";
  } catch {
    return "admin";
  }
}
