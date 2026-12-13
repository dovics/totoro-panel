import { Client, type ConnectConfig, type ClientChannel } from "ssh2";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { openSecret, SecretDecryptError, type ServerAuthMode } from "./server-secrets";

/**
 * SSH connectivity test + the shared connect-options builder.
 *
 * `buildConnectOpts` is the single dispatch point for every SSH consumer
 * (ssh-test, remote deploy, tunnels, log collector, metrics). Auth modes:
 *  - 'ssh-config': resolve the host through the local ~/.ssh/config —
 *    aliases, agent and IdentityFiles are picked up exactly like before
 *  - 'password' / 'private-key': use the AES-256-GCM encrypted secret
 *    stored on the server row; the local config is not consulted
 */

export type SshTestResult = {
  ok: boolean;
  /** `uname -a` output on success. */
  message?: string;
  error?: string;
};

export type SshTarget = {
  /** Host alias (resolved via ~/.ssh/config) or raw hostname/IP. */
  host: string;
  port: number;
  username: string;
  authMode?: ServerAuthMode;
  /** AES-256-GCM ciphertext from servers.secret_enc (password/private-key modes). */
  secretEnc?: string | null;
};

type SshShape = {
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

/**
 * Build ssh2 ConnectConfig for one server row.
 *
 * Dispatches on `authMode`; keeps the legacy behavior untouched for
 * 'ssh-config'. Throws SecretDecryptError when stored credentials cannot
 * be decrypted (e.g. the master key changed between machines).
 */
export function buildConnectOpts(
  target: SshTarget & { authMode?: ServerAuthMode; secretEnc?: string | null },
  opts: { readyTimeout?: number } = {},
): ConnectConfig {
  const authMode: ServerAuthMode = target.authMode ?? "ssh-config";

  // Direct-credential modes: the stored secret is authoritative; the local
  // ~/.ssh/config is NOT consulted (the host value is a raw host/IP).
  if (authMode === "password" || authMode === "private-key") {
    if (!target.secretEnc) {
      throw new SecretDecryptError();
    }
    let secret: ReturnType<typeof openSecret>;
    try {
      secret = openSecret(target.secretEnc);
    } catch (e) {
      if (e instanceof SecretDecryptError) throw e;
      throw new SecretDecryptError();
    }
    const base: ConnectConfig = {
      host: target.host,
      port: target.port,
      username: target.username || "root",
      readyTimeout: opts.readyTimeout ?? 10_000,
      tryKeyboard: false,
    };
    if (authMode === "password") {
      if (!("password" in secret) || !secret.password) throw new SecretDecryptError();
      return { ...base, password: secret.password };
    }
    if (!("privateKey" in secret) || !secret.privateKey) throw new SecretDecryptError();
    return {
      ...base,
      privateKey: secret.privateKey,
      ...(secret.passphrase ? { passphrase: secret.passphrase } : {}),
    };
  }

  // Legacy mode: borrow the operator's own OpenSSH setup.
  const resolved = resolveTarget(target);
  const opts2: ConnectConfig = {
    host: resolved.host,
    port: resolved.port,
    username: resolved.username,
    readyTimeout: opts.readyTimeout ?? 10_000,
    tryKeyboard: false,
  };
  // Prefer the ssh-agent when available, then explicit identity files.
  if (process.env.SSH_AUTH_SOCK) {
    opts2.agent = process.env.SSH_AUTH_SOCK;
  }
  if (resolved.identityFiles.length) {
    opts2.privateKey = readFileSync(resolved.identityFiles[0]!, "utf8");
  }
  return opts2;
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
      conn.connect(buildConnectOpts(target, { readyTimeout: 10_000 }));
    } catch (e) {
      clearTimeout(timer);
      done({ ok: false, error: (e as Error).message });
    }
  });
}

export type { SshShape };
