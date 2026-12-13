import { randomBytes, createCipheriv, createDecipheriv, createHash } from "node:crypto";

/**
 * AES-256-GCM encryption for secret fields (proxy credentials, private keys).
 * Key comes from TOTORO_MASTER_KEY env (any non-empty string; stretched to
 * 32 bytes). Set it in .env — never commit real values.
 */
function getKey(): Buffer {
  const secret = process.env.TOTORO_MASTER_KEY;
  if (!secret) {
    throw new Error(
      "TOTORO_MASTER_KEY is not set. Copy .env.example to .env and set a strong random value.",
    );
  }
  return createHash("sha256").update(secret).digest();
}

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

export function decrypt(payload: string): string {
  const [version, ivB64, tagB64, dataB64] = payload.split(":");
  if (version !== "v1") throw new Error("unknown ciphertext version");
  const decipher = createDecipheriv("aes-256-gcm", getKey(), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

/** Mask a secret for list views / logs. */
export function maskSecret(value: string): string {
  if (value.length <= 6) return "***";
  return `${value.slice(0, 3)}***${value.slice(-3)}`;
}
