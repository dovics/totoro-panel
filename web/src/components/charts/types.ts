/**
 * Shared types for the chart kit (HYPE-114 M2-1).
 *
 * `SeriesPoint` is deliberately detached from the API layer: charts render
 * any (x, y) pair, and pages map their API rows onto it.
 */

/** One point of a line series; `t` is a unix millisecond timestamp. */
export type SeriesPoint = { t: number; v: number };

/** A named line series rendered in one color family. */
export type Series = {
  key: string;
  label: string;
  color: string; // CSS custom property reference, e.g. "var(--chart-up)"
  points: SeriesPoint[];
};

/** Tooltip payload handed to the chart's renderer. */
export type HoverState = {
  /** Column index the pointer snapped to (>= 0 only when a point is hit). */
  index: number;
  /** Column center in SVG coordinates. */
  x: number;
  /** Per-series values at this column. */
  values: { label: string; color: string; value: number }[];
};

/** Formatters shared by every chart tooltip / legend. */
export function fmtAxisRate(bps: number): string {
  if (!bps || bps < 1) return "0";
  const units = ["B/s", "K", "M", "G"];
  let v = bps;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(0)}${units[i]}`;
}

/** "2026-12-16" → "12-16" (day tick labels). */
export function dayLabel(day: string): string {
  return day.slice(5);
}
