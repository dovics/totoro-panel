import { describe, test, expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

// HYPE-108: copy guard. User-facing copy must say 本机代理 — the old
// 本机出口 label leaked back into the nav and dashboard after the HYPE-102
// rename, so it is now forbidden in the frontend source. Add further banned
// strings here as copy rules accumulate.
const FORBIDDEN: readonly string[] = ["本机出口"];

// The SPA lives in web/; scan all of it (source, index.html, configs).
const WEB_ROOT = join(import.meta.dir, "..", "..", "web");

const SCANNED_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".html", ".css", ".json"]);
const SKIPPED_DIRS = new Set(["node_modules", "dist", ".tmp"]);

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) yield* walk(join(dir, entry.name));
    } else if (SCANNED_EXTS.has(extname(entry.name))) {
      yield join(dir, entry.name);
    }
  }
}

describe("web copy guard", () => {
  test(`frontend source never contains banned copy: ${FORBIDDEN.join(", ")}`, () => {
    const offenders: string[] = [];
    for (const file of walk(WEB_ROOT)) {
      const lines = readFileSync(file, "utf8").split("\n");
      for (const [i, line] of lines.entries()) {
        for (const word of FORBIDDEN) {
          if (line.includes(word)) offenders.push(`${file}:${i + 1} ${line.trim()}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
