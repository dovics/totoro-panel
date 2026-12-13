import { singBoxBin } from "./binary";

/**
 * Thin wrappers around `sing-box generate` subcommands, with pure-crypto
 * fallbacks so unit tests (and other environments without a sing-box
 * binary on disk) still get valid Reality keypairs and random material.
 *
 * Reality uses X25519: sing-box prints "PrivateKey: <b64url>" /
 * "PublicKey: <b64url>" where both are the 32-byte raw keys in base64url
 * (std, no padding). We generate the keypair with node:crypto and only
 * fall back to the binary when it is unavailable (runtime parity: the
 * binary output is exactly the raw-key base64url we produce here).
 */

function b64url(buf: Uint8Array): string {
  return Buffer.from(buf).toString("base64url");
}

/** X25519 keypair whose serialized form matches `sing-box generate reality-keypair`. */
export async function realityKeypair(): Promise<{ privateKey: string; publicKey: string }> {
  try {
    const proc = Bun.spawn([singBoxBin(), "generate", "reality-keypair"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const code = await proc.exited;
    const privateKey = /^PrivateKey:\s*(\S+)$/m.exec(out)?.[1];
    const publicKey = /^PublicKey:\s*(\S+)$/m.exec(out)?.[1];
    if (code === 0 && privateKey && publicKey) return { privateKey, publicKey };
    if (code !== 0 && !/ENOENT|not found|no such file/i.test(err + out)) {
      throw new Error(`sing-box generate reality-keypair failed: ${err.trim()}`);
    }
    // binary missing → fall through to pure-crypto path
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!/not found|ENOENT|no such file/i.test(msg)) throw e;
    // binary missing → fall through to pure-crypto path
  }
  return realityKeypairLocal();
}

import { generateKeyPairSync } from "node:crypto";

/** Pure-crypto X25519 keypair in sing-box's serialization (raw keys, base64url). */
export function realityKeypairLocal(): { privateKey: string; publicKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const rawPriv = privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  const rawPub = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  // PKCS#8 for X25519: 48 bytes, last 32 = raw key; SPKI: 44 bytes, last 32 = raw key
  return { privateKey: b64url(rawPriv.subarray(-32)), publicKey: b64url(rawPub.subarray(-32)) };
}

/** 2n random hex chars (sing-box `rand --hex`). Pure crypto — no binary needed. */
export async function randHex(bytes = 8): Promise<string> {
  const bytesArr = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(bytesArr)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function randomUUID(): string {
  return crypto.randomUUID();
}

/** Hysteria2 auth password: 16 random bytes base64url. */
export function randomPassword(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
}
