/**
 * Self-signed certificate generation for inbound protocols that terminate
 * TLS themselves (Hysteria2). The PEM pair is stored inside the inbound's
 * config (masked in snapshots) and rendered into the sing-box config.
 *
 * Clients skip verification for these protocols (insecure=1 in share links,
 * the default in common clients), so a self-signed cert is sufficient.
 */

/**
 * Generate a self-signed RSA-2048 certificate for `commonName`, valid for
 * ~10 years. Returns PEM strings for sing-box tls.certificate / tls.key.
 */
export async function generateCertificates(
  commonName: string,
): Promise<{ cert: string; key: string }> {
  const { generate } = await import("selfsigned");
  const pems = await generate([{ name: "commonName", value: commonName }], {
    keySize: 2048,
    notAfterDate: new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000),
    algorithm: "sha256",
    extensions: [
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", keyCertSign: true, digitalSignature: true, keyEncipherment: true },
      {
        name: "subjectAltName",
        altNames: [
          { type: 2, value: commonName },
          { type: 2, value: "localhost" },
        ],
      },
    ],
  } as never);
  const out = pems as unknown as { cert: string; private: string };
  return { cert: out.cert, key: out.private };
}
