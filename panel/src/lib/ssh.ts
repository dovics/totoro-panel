import { Client, type ConnectConfig, type ClientChannel } from "ssh2";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * SSH connectivity test (stage 1 scope: register servers, test, no deploy).
 *
 * The panel runs on the operator's own machine, so it reuses the local
 * OpenSSH setup: host aliases in ~/.ssh/config and the default agent or
 * identity files. No credentials are stored by the panel in this stage.
 */

export type SshTestResult = {
  ok: boolean;
  /** `uname -a` output on success. */
  message?: string;
  error?: string;
};

type SshTarget = {
  /** Host alias (resolved via ~/.ssh/config) or raw hostname/IP. */
  host: string;
  port: number;
  username: string;
};

function sshDir(): string {
  return path.join(os.homedir(), ".ssh");
}

/** Minimal ~/.ssh/config parser: Host / HostName / User / Port / IdentityFile. */
export function parseSshConfig(text: string): Map<string, { hostName?: string; user?: string; port?: number; identityFiles: string[] }> {
  const hosts = new Map<string, { hostName?: string; user?: string; port?: number; identityFiles: string[] }>();
  let current: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(\S+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (key === "host") {
      current = value === "*" ? null : value;
      if (current && !hosts.has(current)) hosts.set(current, { identityFiles: [] });
    } else if (current) {
      const entry = hosts.get(current)!;
      if (key === "hostname") entry.hostName = value;
      else if (key === "user") entry.user = value;
      else if (key === "port") entry.port = Number(value) || undefined;
      else if (key === "identityfile") entry.identityFiles.push(value.replace(/^~(?=\/|\\|$)/, os.homedir()));
    }
  }
  return hosts;
}

/** Resolve a possibly-alias target against ~/.ssh/config. */
export function resolveTarget(target: SshTarget): SshTarget & { identityFiles: string[] } {
  let out = { ...target, identityFiles: [] as string[] };
  try {
    const cfgPath = path.join(sshDir(), "config");
    const cfg = parseSshConfig(readFileSync(cfgPath, "utf8"));
    const entry = cfg.get(target.host);
    if (entry) {
      out = {
        host: entry.hostName ?? target.host,
        port: target.port !== 22 ? target.port : (entry.port ?? target.port),
        username: target.username || entry.user || "root",
        identityFiles: entry.identityFiles,
      };
    }
  } catch {
    // No readable ~/.ssh/config — use the raw target as-is.
  }
  return out;
}

function connectOpts(target: SshTarget): ConnectConfig {
  const resolved = resolveTarget(target);
  const opts: ConnectConfig = {
    host: resolved.host,
    port: resolved.port,
    username: resolved.username,
    readyTimeout: 10_000,
    tryKeyboard: false,
  };
  // Prefer the ssh-agent when available, then explicit identity files.
  if (process.env.SSH_AUTH_SOCK) {
    opts.agent = process.env.SSH_AUTH_SOCK;
  }
  if (resolved.identityFiles.length) {
    opts.privateKey = readFileSync(resolved.identityFiles[0]!, "utf8");
  }
  return opts;
}

/**
 * Connect and run `uname -a`. Resolves with the output on success or an
 * error message on failure; never throws.
 */
export function sshTest(target: SshTarget, timeoutMs = 12_000): Promise<SshTestResult> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: SshTestResult) => {
      if (settled) return;
      settled = true;
      try { conn.end(); } catch { /* ignore */ }
      resolve(r);
    };

    const conn = new Client();
    const timer = setTimeout(() => done({ ok: false, error: "连接超时（10s）" }), timeoutMs);

    conn
      .on("ready", () => {
        conn.exec("uname -a", (err?: Error, stream?: ClientChannel) => {
          if (err || !stream) {
            clearTimeout(timer);
            return done({ ok: false, error: `exec 失败: ${err?.message ?? "unknown"}` });
          }
          let out = "";
          let errOut = "";
          stream
            .on("close", () => {
              clearTimeout(timer);
              if (out.trim()) done({ ok: true, message: out.trim() });
              else done({ ok: false, error: errOut.trim() || "命令无输出" });
            })
            .on("data", (d: Buffer) => { out += d.toString(); });
          stream.stderr?.on("data", (d: Buffer) => { errOut += d.toString(); });
        });
      })
      .on("error", (err) => {
        clearTimeout(timer);
        done({ ok: false, error: err.message });
      });

    try {
      conn.connect(connectOpts(target));
    } catch (e) {
      clearTimeout(timer);
      done({ ok: false, error: (e as Error).message });
    }
  });
}
