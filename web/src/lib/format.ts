/**
 * Single source of truth for human-readable value formatting (HYPE-116 M4-1).
 * These helpers used to be copied per page with drifting behavior (three
 * fmtBytes variants); import them from here instead.
 */

/** Byte count → "1.2 MB" / "830 B" (0 → "0 B"). */
export function fmtBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** Throughput in bytes/s → "5.0 MB/s" (0 → "0 B/s"). */
export function fmtRate(bps: number): string {
  if (!bps || bps < 1) return "0 B/s";
  const units = ["B/s", "KB/s", "MB/s", "GB/s"];
  let v = bps;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** Coarse elapsed time since startIso, re-rendered against nowMs. */
export function fmtDuration(startIso: string, nowMs: number): string {
  const ms = Math.max(0, nowMs - new Date(startIso).getTime());
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${m % 60}m`;
  return `${Math.floor(h / 24)}d${h % 24}h`;
}
