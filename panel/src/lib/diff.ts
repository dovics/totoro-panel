import { readdirSync, readFileSync, existsSync } from "node:fs";
import { maskRenderedConfig } from "./mask";

/**
 * Diff between two rendered sing-box configs, computed on their raw JSON
 * values. Returns per-JSON-path changed/added/removed entries plus the raw
 * unified text diff. Sensitive values are masked before diffing.
 */

export type ConfigDiffLine = {
  kind: "changed" | "added" | "removed";
  path: string;
  before?: string;
  after?: string;
};

/** Flatten JSON into scalar leaf paths ("inbounds[0].listen_port" style). */
function flatten(value: unknown, prefix = "", out: Map<string, string> = new Map()): Map<string, string> {
  if (value === null || value === undefined) {
    out.set(prefix, "null");
  } else if (Array.isArray(value)) {
    if (value.length === 0) out.set(prefix, "[]");
    value.forEach((v, i) => flatten(v, `${prefix}[${i}]`, out));
  } else if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) out.set(prefix, "{}");
    for (const [k, v] of entries) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else {
    out.set(prefix, JSON.stringify(value));
  }
  return out;
}

export function configDiff(beforeJson: string, afterJson: string): {
  lines: ConfigDiffLine[];
  unified: string;
} {
  // Diff the masked forms so secrets never reach snapshot/audit surfaces.
  const before = maskRenderedConfig(beforeJson);
  const after = maskRenderedConfig(afterJson);
  const a = flatten(JSON.parse(before));
  const b = flatten(JSON.parse(after));

  const lines: ConfigDiffLine[] = [];
  const keys = new Set([...a.keys(), ...b.keys()]);
  for (const k of keys) {
    const inA = a.has(k);
    const inB = b.has(k);
    if (inA && inB && a.get(k) !== b.get(k)) {
      lines.push({ kind: "changed", path: k, before: a.get(k), after: b.get(k) });
    } else if (!inA && inB) {
      lines.push({ kind: "added", path: k, after: b.get(k) });
    } else if (inA && !inB) {
      lines.push({ kind: "removed", path: k, before: a.get(k) });
    }
  }
  lines.sort((x, y) => x.path.localeCompare(y.path, undefined, { numeric: true }));

  return { lines, unified: unifiedText(before, after) };
}

/** Simple unified-style text diff (LCS-based) for display. */
function unifiedText(before: string, after: string): string {
  const a = before.split("\n");
  const b = after.split("\n");
  // LCS table (configs are small; fine at this scale)
  const n = a.length, m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out: string[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push(`  ${a[i]}`);
      i++; j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push(`- ${a[i]}`);
      i++;
    } else {
      out.push(`+ ${b[j]}`);
      j++;
    }
  }
  while (i < n) { out.push(`- ${a[i]}`); i++; }
  while (j < m) { out.push(`+ ${b[j]}`); j++; }
  return out.join("\n");
}

/** Directory-free helper for tests/exports. */
export function fileJsonIfExists(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

export function listConfigFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json"));
}
