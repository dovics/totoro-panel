import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Locate the sing-box binary. Resolution order:
 *  1. TOTORO_SINGBOX_BIN env var
 *  2. tools/sing-box/sing-box(.exe) — gitignored local install, searched
 *     relative to the cwd (panel/), the repo root, and the parent of the
 *     repo (robust to bun --cwd and worktree layouts)
 * Binaries are never committed; see docs/local-singbox.md.
 */
export function singBoxBin(): string {
  const fromEnv = process.env.TOTORO_SINGBOX_BIN;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const exe = process.platform === "win32" ? "sing-box.exe" : "sing-box";
  for (const rel of ["tools/sing-box", "../tools/sing-box", "../../tools/sing-box"]) {
    const candidate = path.resolve(process.cwd(), rel, exe);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `sing-box binary not found (looked at TOTORO_SINGBOX_BIN, tools/sing-box). See docs/local-singbox.md.`,
  );
}
