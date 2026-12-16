import { useMemo } from "react";
import type { Series } from "./types";
import { fmtAxisRate } from "./types";
import { useChartHover } from "./useChartHover";

/**
 * LineChart — SVG line/area chart, zero dependencies (HYPE-114 M2-1).
 * Successor of the Traffic page's hand-rolled DailyChart kernel.
 *
 * - one or more series (dashboard uses ↑ up = emerald / ↓ down = sky),
 *   gradient area fill + 2px line
 * - Y axis with ~4 nice-number ticks, X ticks auto-thinned to ~6
 * - hover tooltip snapped to the nearest sample column (mouse + touch)
 * - empty state when there is nothing to draw
 *
 * Colors come from CSS custom properties on the token layer
 * (`tokens.css`), so light/dark themes both stay correct.
 */

const W = 720; // viewBox width (horizontally stretched by preserveAspectRatio)
const H = 220; // viewBox height
const PAD = { l: 46, r: 10, t: 12, b: 10 };
const PLOT_W = W - PAD.l - PAD.r;
const PLOT_H = H - PAD.t - PAD.b;

/** Nice ticks à la d3: covers `max` with steps from the 1/2/5×10ⁿ ladder. */
export function niceTicks(max: number, count = 4): number[] {
  if (!(max > 0) || !Number.isFinite(max)) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm >= 5 ? 5 : norm >= 2 ? 2 : 1) * mag;
  const top = Math.ceil(max / step) * step;
  const out: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) out.push(v);
  return out;
}

export function LineChart({
  series,
  height = 220,
  emptyText = "暂无数据",
  formatValue = fmtAxisRate,
  formatX,
}: {
  series: Series[];
  /** Rendered height in px (width follows the container). */
  height?: number;
  /** Empty-state text; pass `null` to hide the chart body entirely. */
  emptyText?: string | null;
  /** Tooltip / axis value formatter (defaults to compact rate formatting). */
  formatValue?: (v: number) => string;
  /** Tooltip x-axis line: formatted timestamp of the hovered column. */
  formatX?: (t: number) => string;
}) {
  // column count from the first series; every series must share it
  const n = series[0]?.points.length ?? 0;
  const vMax = useMemo(
    () => Math.max(0, ...series.flatMap((s) => s.points.map((p) => p.v))),
    [series],
  );
  // HYPE-114: hover state lives in useChartHover; a separate useState here
  // would never be written (tooltip silently dead), so consume it directly.
  const hover = useChartHover(n);
  const hoverIdx = hover.hoverIndex;
  const ticks = useMemo(() => niceTicks(vMax), [vMax]);
  const yTop = ticks[ticks.length - 1] || 1;

  const hasData = n > 0 && series.some((s) => s.points.some((p) => p.v > 0));
  const xAt = (i: number) => PAD.l + (n > 1 ? (i / (n - 1)) * PLOT_W : PLOT_W / 2);
  const yAt = (v: number) => PAD.t + PLOT_H - (Math.min(v, yTop) / yTop) * PLOT_H;

  const paths = useMemo(() => {
    return series.map((s) => {
      let line = "";
      s.points.forEach((p, i) => {
        line += `${i === 0 ? "M" : "L"}${xAt(i).toFixed(2)},${yAt(p.v).toFixed(2)}`;
      });
      const area =
        n > 1
          ? `${line}L${xAt(n - 1).toFixed(2)},${(PAD.t + PLOT_H).toFixed(2)}L${xAt(0).toFixed(2)},${(PAD.t + PLOT_H).toFixed(2)}Z`
          : "";
      return { key: s.key, line, area };
    });
    // geometry helpers close over n/yTop only
  }, [series, n, yTop]);

  if (!hasData) {
    if (emptyText === null) return null;
    return (
      <div
        className="flex items-center justify-center rounded-lg border border-dashed text-sm text-zinc-500"
        style={{ height, borderColor: "var(--chart-grid)" }}
      >
        {emptyText}
      </div>
    );
  }

  const hoverT = hoverIdx >= 0 && hoverIdx < n ? series[0]?.points[hoverIdx]?.t ?? null : null;
  const hoverXFrac = hoverIdx >= 0 ? (xAt(hoverIdx) - PAD.l) / PLOT_W : 0;
  const tipLeft = hoverIdx >= 0 ? `${(hoverXFrac * 100).toFixed(2)}%` : "0%";
  const tipFlip = hoverXFrac > 0.72;

  // x tick indices: keep ~6 evenly spaced columns
  const tickEvery = Math.max(1, Math.ceil(n / 6));

  const fmtTs = (t: number) =>
    formatX
      ? formatX(t)
      : new Date(t).toLocaleTimeString("zh-CN", { hour12: false });

  return (
    <div className="min-w-0">
      {/* legend */}
      <div className="mb-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs" style={{ color: "var(--chart-legend)" }}>
        {series.map((s) => (
          <span key={s.key} className="flex items-center gap-1.5">
            <span className="inline-block size-2 rounded-full" style={{ background: s.color }} />
            {s.label}
          </span>
        ))}
      </div>

      <div
        ref={hover.ref}
        data-cols={n}
        className="relative select-none"
        style={{ touchAction: "pan-y" }}
        onPointerMove={hover.handlers.onPointerMove}
        onPointerDown={hover.handlers.onPointerDown}
        onPointerUp={hover.handlers.onPointerUp}
        onPointerLeave={hover.handlers.onPointerLeave}
      >
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="block w-full" style={{ height }}>
          <defs>
            {series.map((s) => (
              <linearGradient key={s.key} id={`line-grad-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={s.color} stopOpacity={0.25} />
                <stop offset="100%" stopColor={s.color} stopOpacity={0.03} />
              </linearGradient>
            ))}
          </defs>

          {/* y grid + tick labels */}
          {ticks.map((tv) => {
            const y = yAt(tv);
            return (
              <g key={tv}>
                <line
                  x1={PAD.l}
                  x2={W - PAD.r}
                  y1={y}
                  y2={y}
                  stroke="var(--chart-grid)"
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                />
                <text
                  x={PAD.l - 6}
                  y={y + 3.5}
                  textAnchor="end"
                  fontSize={10}
                  fill="var(--chart-axis)"
                  style={{ userSelect: "none" }}
                >
                  {formatValue(tv)}
                </text>
              </g>
            );
          })}

          {/* areas first (down drawn before up so up stays on top), then lines */}
          {paths
            .slice()
            .reverse()
            .map((p) => (
              <path key={`a-${p.key}`} d={p.area} fill={`url(#line-grad-${p.key})`} />
            ))}
          {paths.map((p) => (
            <path
              key={`l-${p.key}`}
              d={p.line}
              fill="none"
              stroke={series.find((s) => s.key === p.key)!.color}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}

          {/* hover cursor */}
          {hoverIdx >= 0 && (
            <line
              x1={xAt(hoverIdx)}
              x2={xAt(hoverIdx)}
              y1={PAD.t}
              y2={PAD.t + PLOT_H}
              stroke="var(--chart-cursor)"
              strokeDasharray="3 3"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>

        {/* hover dots + tooltip: HTML overlay so dots stay round and the tip
            never gets squashed by the non-uniform viewBox scaling */}
        {hoverIdx >= 0 && (
          <div className="pointer-events-none absolute inset-0">
            <span
              className="absolute top-0 h-full w-px"
              style={{ left: tipLeft, background: "var(--chart-cursor)", opacity: 0.6 }}
            />
            {series.map((s) => {
              const p = s.points[hoverIdx];
              if (!p) return null;
              return (
                <span
                  key={`dot-${s.key}`}
                  className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-zinc-950"
                  style={{
                    left: `${((xAt(hoverIdx) - PAD.l) / PLOT_W) * 100}%`,
                    top: `${(1 - Math.min(p.v, yTop) / yTop) * 100}%`,
                    background: s.color,
                  }}
                />
              );
            })}
            <div
              className="absolute top-1 z-10 min-w-32 rounded-lg border bg-zinc-950/95 px-2.5 py-1.5 text-xs shadow-lg backdrop-blur"
              style={{
                left: tipLeft,
                transform: tipFlip ? "translateX(calc(-100% - 10px))" : "translateX(10px)",
                borderColor: "var(--chart-grid)",
                color: "var(--chart-legend)",
              }}
            >
              {hoverT !== null && (
                <div className="mb-0.5 font-mono text-[10px]" style={{ color: "var(--chart-axis)" }}>
                  {fmtTs(hoverT)}
                </div>
              )}
              {series.map((s) => (
                <div key={`tip-${s.key}`} className="flex items-center gap-1.5 whitespace-nowrap">
                  <span className="inline-block size-2 rounded-full" style={{ background: s.color }} />
                  <span>{s.label}</span>
                  <b className="ml-auto pl-3 font-mono text-zinc-100">{formatValue(s.points[hoverIdx]?.v ?? 0)}</b>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* x tick labels */}
      <div className="relative h-4" style={{ marginLeft: `${(PAD.l / W) * 100}%`, marginRight: `${(PAD.r / W) * 100}%` }}>
        {series[0]?.points.map((p, i) =>
          i % tickEvery === 0 || i === n - 1 ? (
            <span
              key={i}
              className="absolute -translate-x-1/2 whitespace-nowrap font-mono text-[10px]"
              style={{ left: `${(i / Math.max(1, n - 1)) * 100}%`, color: "var(--chart-axis)" }}
            >
              {fmtTs(p.t)}
            </span>
          ) : null,
        )}
      </div>
    </div>
  );
}
