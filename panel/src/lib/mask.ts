import type { Inbound, User } from "../db/schema";

/**
 * Secret masking for config snapshots / exports / audit trails.
 *
 * The masked output is what gets persisted or shown; the real values always
 * live in the DB (credentials) or in the applied config file. Revealing a
 * masked field is a separate audited action (future: per-field reveal API).
 */

type VlessConfig = { realityPrivateKey?: string; realityPublicKey?: string; shortIds?: string[]; serverName?: string };
type Hysteria2Config = { obfsPassword?: string; masquerade?: string };

/** Deep-mask well-known secret fields inside an inbound's config object. */
export function maskInboundConfig(type: string, config: unknown): Record<string, unknown> {
  const cfg = { ...((config ?? {}) as Record<string, unknown>) };
  if (type === "vless") {
    const c = cfg as VlessConfig;
    if (typeof c.realityPrivateKey === "string" && c.realityPrivateKey) c.realityPrivateKey = "***";
    if (typeof c.realityPublicKey === "string" && c.realityPublicKey) c.realityPublicKey = "***";
  }
  if (type === "hysteria2") {
    const c = cfg as Hysteria2Config;
    if (typeof c.obfsPassword === "string" && c.obfsPassword) c.obfsPassword = "***";
  }
  return cfg;
}

/** Mask credential material inside a user_inbound row (encrypted at rest). */
export function maskCredential(_credentialEncrypted: string): string {
  return "***";
}

/** Mask user fields (none secret today; hook for future per-user secrets). */
export function maskUser(user: User): User {
  return { ...user };
}

/** Mask a fully rendered sing-box config JSON (string in, string out). */
export function maskRenderedConfig(json: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return json; // not valid JSON — return as-is rather than corrupting
  }
  const root = parsed as { inbounds?: Array<Record<string, unknown>> };
  if (Array.isArray(root?.inbounds)) {
    for (const inb of root.inbounds) {
      const tls = inb?.tls as Record<string, unknown> | undefined;
      const reality = tls?.reality as Record<string, unknown> | undefined;
      if (reality && typeof reality.private_key === "string" && reality.private_key) {
        reality.private_key = "***";
      }
      if (inb?.type === "hysteria2") {
        const obfs = inb?.obfs as Record<string, unknown> | undefined;
        if (obfs && typeof obfs.password === "string" && obfs.password) obfs.password = "***";
        const htls = inb?.tls as Record<string, unknown> | undefined;
        if (htls && typeof htls.key === "string" && htls.key) htls.key = "***";
        if (htls && typeof htls.certificate === "string" && htls.certificate) htls.certificate = "***";
        // hysteria2 users carry plain passwords
        if (Array.isArray(inb.users)) {
          inb.users = (inb.users as Record<string, unknown>[]).map((u) =>
            typeof u.password === "string" && u.password ? { ...u, password: "***" } : u,
          );
        }
      }
      // vless users carry uuids — also credential material
      if (inb?.type === "vless" && Array.isArray(inb.users)) {
        inb.users = (inb.users as Record<string, unknown>[]).map((u) =>
          typeof u.uuid === "string" && u.uuid ? { ...u, uuid: "***" } : u,
        );
      }
    }
  }
  return JSON.stringify(parsed, null, 2);
}
