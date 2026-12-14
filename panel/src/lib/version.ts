/**
 * Single source of truth for the panel's version string.
 *
 * The version comes from the git tag (v-prefixed semver, e.g. v0.4.0):
 * - CI image builds (ci-main.yml → deploy/Dockerfile) bake the tag into the
 *   compiled binary as MANIFEST_VERSION; the same tag becomes the image tag.
 * - Local dev/`bun run` builds fall back to the git tag via precompile.ts.
 *
 * So a release image built from tag v0.4.0 reports "0.4.0+<full sha>" on
 * GET /api/version, matching its GHCR tags 0.4.0 and <full sha> exactly.
 * Untagged builds (local dev) just report the bare semver base.
 */
export const PANEL_VERSION = "0.4.0";

declare const MANIFEST_VERSION: string | undefined;

/** Short git sha suffix for a tagged build; empty for local dev builds. */
export function panelVersionSuffix(): string {
  try {
    return typeof MANIFEST_VERSION === "string" ? MANIFEST_VERSION : "";
  } catch {
    return "";
  }
}

export function panelVersion(): string {
  const suffix = panelVersionSuffix();
  return suffix ? `${PANEL_VERSION}+${suffix}` : PANEL_VERSION;
}
