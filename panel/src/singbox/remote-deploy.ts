import { renderConfig, type RenderResult } from "./render";
import { LOCAL_SERVER_ID, isLocalInstanceId } from "../lib/local-instance";
import { getDb } from "../db";
import { servers, inbounds, users, userInbound } from "../db/schema";
import { eq } from "drizzle-orm";
import { connectRemote, runSteps, type Connection, type RemoteTarget } from "../lib/remote";
import type { ServerAuthMode } from "../lib/server-secrets";
import { INSTALL_SCRIPT } from "./installer-script";
import { isV2rayNotIncludedError, stripV2rayApi, V2RAY_DOWNGRADE_WARNING } from "./stats-mode";

/**
 * Remote deployment pipeline (stage 4, HYPE-85).
 *
 * Everything runs over SSH against a remote server registered in the
 * panel (`servers.type = 'ssh'`):
 *  - install: sing-box binary + systemd unit + /etc/sing-box (idempotent)
 *             reports whether the installed binary supports the v2ray_api
 *             (traffic accounting) build tag
 *  - deploy:  upload -> remote `sing-box check` -> backup -> atomic mv ->
 *             restart -> health check; any failure keeps the old config
 *  - status:  version / service state / system info
 *
 * Commands are executed here and summarized for the routes, which write
 * them into the audit log. No secrets are embedded in command lines.
 */

export const SINGBOX_VERSION = process.env.TOTORO_SINGBOX_VERSION ?? "1.14.9";
export const CLASH_API_PORT = 9090;
export const V2RAY_API_PORT = 10085;

const SB_BIN = "/usr/local/bin/sing-box";
const SB_VERSION_CMD = `${SB_BIN} version 2>/dev/null | head -1 | awk '{print $NF}'`;
const SYSTEMD_ACTIVE = "systemctl is-active sing-box 2>/dev/null || true";
const SYSTEMD_ENABLED = "systemctl is-enabled sing-box 2>/dev/null || true";

export type RemoteServerRow = {
  id: string;
  name: string;
  host: string | null;
  port: number | null;
  username: string | null;
  authMode: ServerAuthMode | string;
  /** AES-256-GCM ciphertext (password/private-key auth). */
  secretEnc?: string | null;
};

export type ExecOutput = { name: string; command: string; stdout: string; stderr: string; code: number };

export class DeployError extends Error {
  constructor(
    message: string,
    public readonly stage?: string,
    public readonly output?: string,
  ) {
    super(message);
  }
}

/** RemoteTarget carried through to buildConnectOpts (credential fields included). */
export function targetOf(server: RemoteServerRow): RemoteTarget {
  if (!server.host) throw new DeployError("服务器未配置 SSH 主机", "target");
  // authMode/secretEnc must ride along: buildConnectOpts dispatches stored
  // password/private-key credentials on them; dropping either silently
  // degrades every connection to ssh-config mode (no auth material for a
  // raw host/IP -> "All configured authentication methods failed").
  return {
    host: server.host,
    port: server.port ?? 22,
    username: server.username ?? "root",
    authMode: server.authMode as RemoteTarget["authMode"],
    secretEnc: server.secretEnc,
  };
}

/** Open a connection and guarantee close() on the way out. */
async function withRemote<T>(server: RemoteServerRow, fn: (remote: Connection) => Promise<T>): Promise<T> {
  const remote = await connectRemote(targetOf(server));
  try {
    return await fn(remote);
  } finally {
    remote.close();
  }
}

/** Render the sing-box config for one server from panel DB state. */
export function renderForServer(
  serverId: string,
  opts: { v2rayApiPort?: number | null } = {},
): RenderResult {
  if (isLocalInstanceId(serverId)) {
    // HYPE-106: the local instance renders via singbox/apply.ts, which
    // merges its own inbounds/users/egress; a servers row would describe
    // a remote host and must never leak into the local render.
    throw new Error("本机实例不走 renderForServer（使用 applyLocal）");
  }
  const db = getDb();
  const [server] = db.select().from(servers).where(eq(servers.id, serverId)).all();
  if (!server) throw new Error(`服务器 ${serverId} 不存在`);
  const inbs = db.select().from(inbounds).where(eq(inbounds.serverId, serverId)).all();
  const usrs = db.select().from(users).all();
  const links = db
    .select()
    .from(userInbound)
    .all()
    .filter((l) => inbs.some((i) => i.id === l.inboundId));
  // Traffic accounting (stage 6) needs a sing-box build with
  // -tags with_v2ray_api on the host. Official release binaries ship
  // without the tag; remoteDeploy downgrades automatically when the
  // remote check rejects the block. TOTORO_STATS_MODE=off opts out.
  const statsMode = (process.env.TOTORO_STATS_MODE ?? "v2ray").toLowerCase();
  const port =
    opts.v2rayApiPort !== undefined
      ? opts.v2rayApiPort
      : statsMode === "off"
        ? null
        : V2RAY_API_PORT;
  return renderConfig({
    server,
    inbounds: inbs,
    users: usrs,
    userInbound: links,
    clashApiPort: CLASH_API_PORT,
    v2rayApiPort: port,
  });
}

/** Ports that must stay open in the firewall = enabled inbounds' listen ports. */
export function proxyPortsFor(serverId: string): number[] {
  const db = getDb();
  return db
    .select()
    .from(inbounds)
    .where(eq(inbounds.serverId, serverId))
    .all()
    .filter((i) => i.enabled)
    .map((i) => i.listenPort);
}

// ---------- firewall ----------------------------------------------------------

/**
 * Allow the proxy ports in ufw (when present) and iptables. Idempotent:
 * iptables rules are only inserted when not already present; ufw allow is
 * naturally idempotent.
 */
export async function ensureFirewall(remote: Connection, ports: number[]): Promise<ExecOutput[]> {
  const uniq = [...new Set(ports)].filter((p) => p > 0 && p < 65536);
  const outputs: ExecOutput[] = [];
  for (const port of uniq) {
    const command =
      `if command -v ufw >/dev/null 2>&1; then ufw allow ${port}/tcp >/dev/null 2>&1 || true; ufw allow ${port}/udp >/dev/null 2>&1 || true; fi; ` +
      `iptables -C INPUT -p tcp --dport ${port} -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport ${port} -j ACCEPT; ` +
      `iptables -C INPUT -p udp --dport ${port} -j ACCEPT 2>/dev/null || iptables -I INPUT -p udp --dport ${port} -j ACCEPT`;
    const r = await remote.exec(command, 30_000);
    outputs.push({ name: `防火墙放行 ${port}`, command, stdout: r.stdout, stderr: r.stderr, code: r.code });
    if (r.code !== 0) {
      throw new DeployError(
        `防火墙放行端口 ${port} 失败：${(r.stderr || r.stdout || "无输出").slice(-500)}`,
        "firewall",
      );
    }
  }
  return outputs;
}

// ---------- binary capability check ------------------------------------------

/**
 * Detect whether the installed sing-box build supports the v2ray_api
 * (traffic stats) config block: `sing-box check` on a minimal config with
 * a v2ray_api experimental section. Safe against any version — a config
 * error means "not supported", a clean check means supported.
 */
export async function checkV2raySupport(
  remote: Connection,
): Promise<{ ok: boolean; message: string }> {
  const probe = `/tmp/totoro-v2ray-probe-${Date.now()}.json`;
  const config = JSON.stringify({
    log: { level: "fatal" },
    experimental: {
      v2ray_api: {
        listen: "127.0.0.1:0",
        stats: { enabled: true, users: [], inbounds: [], outbounds: [] },
      },
    },
    inbounds: [],
    outbounds: [{ type: "direct", tag: "direct" }],
  });
  try {
    await remote.writeFile(probe, config, 0o600, 15_000);
    const r = await remote.exec(`${SB_BIN} check -c ${probe} 2>&1; rm -f ${probe}`, 30_000);
    const out = (r.stdout + r.stderr).toLowerCase();
    if (r.code === 0 && !out.includes("not included")) {
      return { ok: true, message: "二进制支持 v2ray_api（流量统计可用）" };
    }
    if (out.includes("v2ray api is not included") || out.includes("not included in this build")) {
      return {
        ok: false,
        message: "当前 sing-box 为官方发行版，不含 v2ray_api（-tags with_v2ray_api）；流量统计需要自编译或更换构建。面板会继续运行，但用户级流量统计不可用。",
      };
    }
    return { ok: false, message: `v2ray_api 探测失败：${(r.stderr || r.stdout || "未知错误").slice(-200)}` };
  } catch (e) {
    return { ok: false, message: `v2ray_api 探测异常：${(e as Error).message}` };
  }
}

// ---------- install -----------------------------------------------------------

/**
 * Idempotent install of sing-box + systemd unit + config dir. Never touches
 * a running service or an existing config.
 */
export async function remoteInstall(server: RemoteServerRow): Promise<{ ok: true; version: string; v2raySupported: boolean; v2rayMessage: string; outputs: ExecOutput[] }> {
  const outputs: ExecOutput[] = [];
  return withRemote(server, async (remote) => {
    // 1. upload the installer script
    const up = await remote.writeFile("/tmp/totoro-install-singbox.sh", INSTALL_SCRIPT, 0o755, 30_000);
    outputs.push({
      name: "上传安装脚本",
      command: `sftp -> /tmp/totoro-install-singbox.sh (${INSTALL_SCRIPT.length} bytes, 0755)`,
      stdout: up.stdout,
      stderr: up.stderr,
      code: 0,
    });

    // 2. run it (downloads sing-box when missing/different version)
    const run = await remote.exec(`sh /tmp/totoro-install-singbox.sh ${SINGBOX_VERSION}`, 240_000);
    outputs.push({
      name: "执行安装脚本",
      command: `sh /tmp/totoro-install-singbox.sh ${SINGBOX_VERSION}`,
      stdout: run.stdout,
      stderr: run.stderr,
      code: run.code,
    });
    if (run.code !== 0) {
      throw new DeployError(
        `安装失败：${(run.stderr || run.stdout || "无输出").slice(-1000)}`,
        "install",
      );
    }

    // 3. open the firewall for currently configured proxy ports
    const ports = proxyPortsFor(server.id);
    if (ports.length) {
      outputs.push(...(await ensureFirewall(remote, ports)));
    }

    // 4. report installed version + v2ray_api (stats) build support
    const version = (await remote.exec(SB_VERSION_CMD, 15_000)).stdout.trim();
    const v2raySupport = await checkV2raySupport(remote);
    return { ok: true, version: version || SINGBOX_VERSION, v2raySupported: v2raySupport.ok, v2rayMessage: v2raySupport.message, outputs };
  });
}

// ---------- deploy ------------------------------------------------------------

export type DeployResult =
  | { ok: true; warnings: string[] }
  | { ok: false; stage: string; error: string };

/**
 * Full remote deploy pipeline:
 *  1. render config from DB (or use forcedConfig for rollback)
 *  2. upload to a temp staged file
 *  3. remote `sing-box check -c` the staged file
 *  4. back up the current remote config (config.json.bak-<ts>, keep 5)
 *  5. atomic mv staged -> /etc/sing-box/config.json
 *  6. systemctl restart sing-box
 *  7. health check (service active + Clash API probe)
 * A failure at any step before 5 leaves the remote config untouched;
 * the staged file is cleaned up.
 */
export async function remoteDeploy(
  server: RemoteServerRow,
  opts: { forcedConfig?: string } = {},
): Promise<DeployResult> {
  const staged = `/tmp/totoro-config-${server.id}-${Date.now()}.json`;

  try {
    return await withRemote(server, async (remote) => {
      // 2. upload candidate (render errors never touch the remote host)
      let candidate: { json: string; warnings: string[] };
      try {
        candidate =
          opts.forcedConfig !== undefined
            ? { json: opts.forcedConfig, warnings: [] }
            : renderForServer(server.id, { v2rayApiPort: V2RAY_API_PORT });
      } catch (e) {
        return { ok: false as const, stage: "render", error: (e as Error).message };
      }
      try {
        await remote.writeFile(staged, candidate.json, 0o644, 60_000);
      } catch (e) {
        return { ok: false as const, stage: "upload", error: `配置上传失败：${(e as Error).message}` };
      }

      // 3. remote check; on a "v2ray api not included" rejection from an
      // official-release binary, re-render without the stats block and
      // retry once (graceful degradation for user-level traffic stats).
      let json = candidate.json;
      let warnings = candidate.warnings;
      let check = await remote.exec(`${SB_BIN} check -c ${staged}`, 60_000);
      if (
        check.code !== 0 &&
        isV2rayNotIncludedError((check.stderr || check.stdout || "").trim())
      ) {
        // Official-release binary without -tags with_v2ray_api: drop the
        // stats block (from the render or a forced rollback snapshot) and
        // retry once (graceful degradation for user-level traffic stats).
        const downgraded =
          opts.forcedConfig !== undefined
            ? { json: stripV2rayApi(candidate.json), warnings: [] }
            : renderForServer(server.id, { v2rayApiPort: null });
        json = downgraded.json;
        warnings = [...downgraded.warnings, V2RAY_DOWNGRADE_WARNING];
        await remote.writeFile(staged, json, 0o644, 60_000);
        check = await remote.exec(`${SB_BIN} check -c ${staged}`, 60_000);
      }
      if (check.code !== 0) {
        await remote.exec(`rm -f ${staged}`, 10_000).catch(() => undefined);
        const detail = (check.stderr || check.stdout || "无输出").trim().slice(-1000);
        return { ok: false as const, stage: "check", error: `sing-box check 失败：${detail}` };
      }

      // 4+5. backup current config, then atomic move into place
      try {
        await runSteps(remote, [
          {
            name: "备份当前配置",
            command: `if [ -f /etc/sing-box/config.json ]; then cp -a /etc/sing-box/config.json /etc/sing-box/config.json.bak-$(date +%s); fi; ls -1t /etc/sing-box/config.json.bak-* 2>/dev/null | tail -n +6 | xargs -r rm -f`,
          },
          {
            name: "原子替换配置",
            command: `mkdir -p /etc/sing-box && mv ${staged} /etc/sing-box/config.json && chmod 640 /etc/sing-box/config.json`,
          },
        ]);
      } catch (e) {
        await remote.exec(`rm -f ${staged}`, 10_000).catch(() => undefined);
        return { ok: false as const, stage: "write", error: (e as Error).message };
      }

      // 6. restart
      const restart = await remote.exec("systemctl restart sing-box", 45_000);
      if (restart.code !== 0) {
        return {
          ok: false as const,
          stage: "restart",
          error: `systemctl restart 失败：${(restart.stderr || restart.stdout).trim().slice(-800)}`,
        };
      }

      // 7. health check
      const health = await remoteHealthCheckInline(remote);
      if (!health.ok) {
        return { ok: false as const, stage: "health", error: health.error ?? "健康检查失败" };
      }

      return { ok: true as const, warnings };
    });
  } catch (e) {
    if (e instanceof DeployError) return { ok: false, stage: e.stage ?? "ssh", error: e.message };
    return { ok: false, stage: "ssh", error: (e as Error).message };
  }
}

/** Inline health check on an open connection (used by the deploy pipeline). */
async function remoteHealthCheckInline(
  remote: Connection,
): Promise<{ ok: boolean; version?: string; error?: string }> {
  const active = (await remote.exec(SYSTEMD_ACTIVE, 15_000)).stdout.trim();
  if (active !== "active") {
    let statusOut = "";
    try {
      statusOut = (
        await remote.exec("systemctl status sing-box --no-pager -l 2>&1 | tail -15", 15_000)
      ).stdout.trim();
    } catch { /* best effort */ }
    return { ok: false, error: `服务状态 ${active || "unknown"}${statusOut ? `：\n${statusOut}` : ""}` };
  }
  // Clash API probe on the server's loopback; pass when the service is active
  // even if curl is unavailable.
  const probe = await remote.exec(
    "command -v curl >/dev/null 2>&1 && curl -fsS --max-time 3 http://127.0.0.1:9090/version || true",
    10_000,
  );
  return { ok: true, version: probe.stdout.trim() || undefined };
}

// ---------- status ------------------------------------------------------------

export type RemoteStatus = {
  reachable: boolean;
  error?: string;
  system?: { kernel: string; memory: string; cpu: string };
  singbox?: {
    installed: boolean;
    version: string | null;
    serviceActive: boolean;
    serviceEnabled: boolean;
    configExists: boolean;
    configMtime: string | null;
  };
};

export async function remoteStatus(server: RemoteServerRow): Promise<RemoteStatus> {
  try {
    return await withRemote(server, async (remote) => {
      const [uname, mem, nproc, version, active, enabled, cfgStat] = await Promise.all([
        remote.exec("uname -r", 15_000),
        remote.exec("free -m | awk '/^Mem:/{print $3\"/\"$2\" MB\"}'", 15_000),
        remote.exec("nproc", 15_000),
        remote.exec(SB_VERSION_CMD, 15_000),
        remote.exec(SYSTEMD_ACTIVE, 15_000),
        remote.exec(SYSTEMD_ENABLED, 15_000),
        remote.exec(
          "if [ -f /etc/sing-box/config.json ]; then stat -c '%y' /etc/sing-box/config.json; else echo MISSING; fi",
          15_000,
        ),
      ]);
      const cfgMtime = cfgStat.stdout.trim();
      return {
        reachable: true,
        system: {
          kernel: uname.stdout.trim(),
          memory: mem.stdout.trim() || "unknown",
          cpu: `${nproc.stdout.trim() || "?"} vCPU`,
        },
        singbox: {
          installed: !!version.stdout.trim(),
          version: version.stdout.trim() || null,
          serviceActive: active.stdout.trim() === "active",
          serviceEnabled: enabled.stdout.trim() === "enabled",
          configExists: !!cfgMtime && cfgMtime !== "MISSING",
          configMtime: cfgMtime && cfgMtime !== "MISSING" ? cfgMtime : null,
        },
      };
    });
  } catch (e) {
    return { reachable: false, error: (e as Error).message };
  }
}

// ---------- lifecycle ----------------------------------------------------------

export async function remoteServiceAction(
  server: RemoteServerRow,
  action: "start" | "stop",
): Promise<{ ok: boolean; error?: string }> {
  return withRemote(server, async (remote) => {
    const r = await remote.exec(`systemctl ${action} sing-box`, 45_000);
    if (r.code !== 0) {
      return { ok: false, error: (r.stderr || r.stdout || "未知错误").trim().slice(-500) };
    }
    return { ok: true };
  }).catch((e) => ({ ok: false, error: (e as Error).message }));
}

/** Read the currently deployed config from the remote host (raw JSON). */
export async function remoteGetConfig(server: RemoteServerRow): Promise<string | null> {
  try {
    return await withRemote(server, async (remote) => {
      const r = await remote.exec("cat /etc/sing-box/config.json 2>/dev/null", 15_000);
      return r.code === 0 && r.stdout.trim() ? r.stdout : null;
    });
  } catch {
    return null;
  }
}

/** Recent deploy backups kept on the remote host (newest first, max 5). */
export async function remoteListBackups(
  server: RemoteServerRow,
): Promise<Array<{ file: string; mtime: string }>> {
  try {
    return await withRemote(server, async (remote) => {
      const r = await remote.exec(
        "stat -c '%n|%y' /etc/sing-box/config.json.bak-* 2>/dev/null | sort -t- -k3 -r | head -5",
        15_000,
      );
      return r.stdout
        .trim()
        .split("\n")
        .filter((l: string) => l.includes(".bak-"))
        .map((l: string) => {
          const [file, mtime] = l.split("|");
          return { file: file ?? "", mtime: (mtime ?? "").trim() };
        });
    });
  } catch {
    return [];
  }
}

export type { RemoteTarget };
