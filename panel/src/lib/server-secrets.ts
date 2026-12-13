import { createHash } from "node:crypto";
import { encrypt, decrypt } from "./crypto";

/**
 * Stored SSH credentials (HYPE-93).
 *
 * `servers.auth_mode` selects how every SSH consumer (ssh-test, remote
 * deploy, tunnel, log collector, metrics) authenticates:
 *  - 'ssh-config': no stored secret; resolve the host through the local
 *    ~/.ssh/config exactly like before (aliases, agent, IdentityFile)
 *  - 'password':   AES-256-GCM encrypted {password} — used directly by ssh2
 *  - 'private-key': encrypted {privateKey, passphrase?} — injected into ssh2
 *
 * Plaintext lives only in the create/update request body and in the SSH
 * connection options built in memory. Everything that leaves the panel
 * (list/detail responses, backups, audits) sees only the fingerprint.
 */

export type ServerAuthMode = "ssh-config" | "password" | "private-key";

export type StoredSecret =
  | { password: string }
  | { privateKey: string; passphrase?: string };

export type ServerSecretFields = {
  authMode: ServerAuthMode;
  secretEnc: string | null;
  secretFingerprint: string | null;
};

/** Build the fingerprint stored alongside the ciphertext (never plaintext). */
export function fingerprintSecret(secret: StoredSecret): string {
  if ("password" in secret) {
    return maskTail(secret.password);
  }
  return `SHA256:${createHash("sha256").update(secret.privateKey, "utf8").digest("base64").slice(0, 16)}`;
}

function maskTail(value: string): string {
  const tail = value.slice(-4);
  return tail ? `***${tail}` : "***";
}

/** Validate that a candidate secret matches its intended auth mode. */
export function validateSecret(
  authMode: ServerAuthMode,
  secret: unknown,
): StoredSecret | null {
  if (authMode === "ssh-config") return null;
  if (!secret || typeof secret !== "object") return null;
  const s = secret as Record<string, unknown>;
  if (authMode === "password") {
    if (typeof s.password !== "string" || !s.password) return null;
    return { password: s.password };
  }
  // private-key mode
  if (typeof s.privateKey !== "string" || !s.privateKey.trim()) return null;
  const passphrase = typeof s.passphrase === "string" ? s.passphrase : undefined;
  const out: StoredSecret = passphrase
    ? { privateKey: s.privateKey, passphrase }
    : { privateKey: s.privateKey };
  return out;
}

/** Encrypt + fingerprint for storage. Never log the return value's inputs. */
export function sealSecret(secret: StoredSecret): ServerSecretFields {
  return {
    authMode: "privateKey" in secret ? "private-key" : "password",
    secretEnc: encrypt(JSON.stringify(secret)),
    secretFingerprint: fingerprintSecret(secret),
  };
}

/** Decrypted secret for building SSH connect options. */
export function openSecret(secretEnc: string): StoredSecret {
  const raw = decrypt(secretEnc);
  try {
    return JSON.parse(raw) as StoredSecret;
  } catch {
    throw new SecretDecryptError();
  }
}

export class SecretDecryptError extends Error {
  constructor() {
    super("凭证解密失败，请重新填写");
    this.name = "SecretDecryptError";
  }
}
