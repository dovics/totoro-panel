import { Client, type ClientChannel, type ConnectConfig } from "ssh2";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildConnectOpts } from "./ssh";
import type { ServerAuthMode } from "./server-secrets";

/**
 * Remote command execution over SSH (stage 4, HYPE-85).
 *
 * Connection options come from the shared `buildConnectOpts` (lib/ssh.ts):
 * servers either borrow the local OpenSSH setup (`auth_mode='ssh-config'`:
 * host aliases from ~/.ssh/config, agent or identity files — the panel
 * never stores anything) or authenticate with the panel-stored encrypted
 * password / private key.
 *
 * Every remote command executed through here is returned to the caller so
 * routes can write it into the audit log (action + command + output).
 */

export type RemoteTarget = {
  host: string;
  port: number;
  username: string;
  authMode?: ServerAuthMode;
  /** Ciphertext from servers.secret_enc for password/private-key modes. */
  secretEnc?: string | null;
};

export type ExecResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export class RemoteError extends Error {
  constructor(
    message: string,
    public readonly result?: ExecResult,
  ) {
    super(message);
  }
}

function sshDir(): string {
  return path.join(os.homedir(), ".ssh");
}

/** Minimal ~/.ssh/config parser (same subset as lib/ssh.ts). */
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
export function resolveRemoteTarget(target: RemoteTarget): RemoteTarget & { identityFiles: string[] } {
  let out = { ...target, identityFiles: [] as string[] };
  try {
    const cfgPath = path.join(sshDir(), "config");
    const cfg = parseSshConfig(readFileSync(cfgPath, "utf8"));
    // Exact alias match first; when the stored server host is a raw IP that
    // only appears as a HostName inside an alias entry, fall back to that
    // entry — its IdentityFile is how the operator actually authenticates.
    let entry = cfg.get(target.host);
    if (!entry) {
      for (const e of cfg.values()) {
        if (e.hostName && e.hostName === target.host && e.identityFiles.length) {
          entry = e;
          break;
        }
      }
    }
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

function connectOpts(target: RemoteTarget): ConnectConfig {
  // Delegates to the shared builder: ssh-config keeps the alias resolution
  // below, password/private-key inject the decrypted stored secret.
  return buildConnectOpts(target, { readyTimeout: 12_000 });
}

type Connection = {
  conn: Client;
  exec(command: string, timeoutMs?: number): Promise<ExecResult>;
  writeFile(filePath: string, content: string, mode?: number, timeoutMs?: number): Promise<ExecResult>;
  close(): void;
};

export type { Connection };

/**
 * Open one SSH connection with exec + sftp-write capability. The caller
 * must close() it; all errors surface as RemoteError.
 */
export function connectRemote(target: RemoteTarget): Promise<Connection> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try { conn.end(); } catch { /* ignore */ }
      reject(new RemoteError(`SSH 连接失败：${err.message}`));
    };

    conn
      .on("error", fail)
      .on("ready", () => {
        if (settled) return;
        settled = true;

        const exec = (command: string, timeoutMs = 60_000): Promise<ExecResult> =>
          new Promise((res, rej) => {
            let done = false;
            const finish = (r: ExecResult) => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              res(r);
            };
            const timer = setTimeout(() => finish({ code: -1, stdout: "", stderr: "远程命令超时" }), timeoutMs);

            conn.exec(command, (err?: Error, stream?: ClientChannel) => {
              if (err || !stream) {
                clearTimeout(timer);
                return rej(new RemoteError(`远程执行失败：${err?.message ?? "unknown"}`));
              }
              let stdout = "";
              let stderr = "";
              stream
                .on("close", (code?: number) => finish({ code: code ?? -1, stdout, stderr }))
                .on("data", (d: Buffer) => { stdout += d.toString(); });
              stream.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
            });
          });

        const writeFile = (filePath: string, content: string, mode = 0o600, timeoutMs = 30_000): Promise<ExecResult> =>
          new Promise((res, rej) => {
            let done = false;
            const finish = (r: ExecResult) => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              res(r);
            };
            const timer = setTimeout(() => finish({ code: -1, stdout: "", stderr: "远程上传超时" }), timeoutMs);

            conn.sftp((err, sftp) => {
              if (err || !sftp) {
                clearTimeout(timer);
                return rej(new RemoteError(`SFTP 打开失败：${err?.message ?? "unknown"}`));
              }
              const tmp = `${filePath}.tmp-${Date.now()}`;
              sftp.writeFile(tmp, content, (err2) => {
                if (err2) {
                  clearTimeout(timer);
                  try { sftp.end(); } catch { /* ignore */ }
                  return rej(new RemoteError(`远程写入失败：${err2.message}`));
                }
                sftp.chmod(tmp, mode, (chmodErr) => {
                  sftp.end();
                  if (chmodErr) {
                    clearTimeout(timer);
                    return rej(new RemoteError(`chmod 失败：${chmodErr.message}`));
                  }
                  // atomically rename tmp -> final path so readers never see
                  // a partial file and the caller can exec it immediately
                  conn.exec(`mv ${tmp} ${filePath} && test -f ${filePath}`, (mvErr?: Error, stream?: ClientChannel) => {
                    if (mvErr || !stream) {
                      clearTimeout(timer);
                      return rej(new RemoteError(`mv 失败：${mvErr?.message ?? "unknown"}`));
                    }
                    let out = "";
                    let errOut = "";
                    stream
                      .on("close", (code?: number) => {
                        clearTimeout(timer);
                        if (code === 0) res({ code: 0, stdout: filePath, stderr: "" });
                        else rej(new RemoteError(`mv 失败：${errOut || out || "unknown"}`));
                      })
                      .on("data", (d: Buffer) => { out += d.toString(); });
                    stream.stderr?.on("data", (d: Buffer) => { errOut += d.toString(); });
                  });
                });
              });
            });
          });

        resolve({
          conn,
          exec,
          writeFile,
          close: () => { try { conn.end(); } catch { /* ignore */ } },
        });
      });

    try {
      conn.connect(connectOpts(target));
    } catch (e) {
      fail(e as Error);
    }
  });
}

/**
 * Run a sequence of commands on one connection; stops at the first non-zero
 * exit and includes the failed step's output in the error.
 */
export async function runSteps(
  remote: Connection,
  steps: Array<{ name: string; command: string; timeoutMs?: number }>,
): Promise<{ outputs: Array<{ name: string; result: ExecResult }> }> {
  const outputs: Array<{ name: string; result: ExecResult }> = [];
  for (const step of steps) {
    const result = await remote.exec(step.command, step.timeoutMs);
    outputs.push({ name: step.name, result });
    if (result.code !== 0) {
      throw new RemoteError(
        `步骤「${step.name}」失败（exit ${result.code}）：${(result.stderr || result.stdout || "无输出").slice(-800)}`,
        result,
      );
    }
  }
  return { outputs };
}
