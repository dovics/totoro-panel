/**
 * Docker build entry (stage 9, HYPE-90): builds the frontend, inlines the
 * dist into panel/src/web-dist.ts, then compiles the whole panel into a
 * single self-contained executable.
 *
 * Run inside the repo root container: bun scripts/precompile.ts
 */
import { $ } from "bun";

console.log("[precompile] building frontend...");
await $`bun run --cwd web build`.quiet();

console.log("[precompile] embedding web dist...");
await $`bun scripts/embed-web-dist.ts web/dist panel/src/web-dist.ts`;

console.log("[precompile] compiling panel binary...");
// cpu-features (ssh2 optional dep) does `require('../build/Release/cpufeatures.node')`
// at runtime — ssh2 guards it with try/catch, but bun's bundler fails to
// statically resolve the .node path at build time, so keep it external.
// Stamp the short git SHA so /api/version can identify the deployed build.
// --git-sha <sha> overrides auto-detection: docker builds COPY the tree
// (no .git inside the image), so ci-main.yml passes github.sha here.
let gitSha = "";
const shaFlag = process.argv.indexOf("--git-sha");
if (shaFlag > 0 && process.argv[shaFlag + 1]) {
  gitSha = process.argv[shaFlag + 1]!;
} else {
  try {
    gitSha = (await $`git rev-parse --short HEAD`.quiet().text()).trim();
  } catch {
    // not a git checkout (e.g. copied tree) — build without a SHA suffix
  }
}
const defines = gitSha ? ["--define", `MANIFEST_VERSION="${gitSha}"`] : [];
await $`bun build --compile --external cpu-features ${defines} --outfile dist/totoro-panel panel/src/server.ts`;

console.log("[precompile] done: dist/totoro-panel");
