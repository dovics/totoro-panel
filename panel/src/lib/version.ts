/**
 * Single source of truth for the panel's version string.
 *
 * MANIFEST_VERSION comes from scripts/precompile.ts, which stamps the
 * short git commit into the Docker binary at build time (embedded as a
 * define). Source/bun-run builds fall back to "dev".
 *
 * Bump PANEL_VERSION (semver) for every release-worthy change so the
 * dashboard and /api/version can tell deployments apart.
 */
export const PANEL_VERSION = "0.4.0";

declare const MANIFEST_VERSION: string | undefined;

export function panelVersion(): string {
  try {
    // defined only in the compiled binary (see scripts/precompile.ts)
    return typeof MANIFEST_VERSION === "string" && MANIFEST_VERSION
      ? `${PANEL_VERSION}+${MANIFEST_VERSION}`
      : PANEL_VERSION;
  } catch {
    return PANEL_VERSION;
  }
}
