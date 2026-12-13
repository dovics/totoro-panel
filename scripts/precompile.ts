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
await $`bun build --compile --external cpu-features --outfile dist/totoro-panel panel/src/server.ts`;

console.log("[precompile] done: dist/totoro-panel");
