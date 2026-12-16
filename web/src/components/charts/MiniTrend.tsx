import { useMemo, useState } from "react";

/**
 * MiniTrend — single-series mini area chart with hover readout
 * (HYPE-114 M2-4). Upgrade of the old 40px borderless `<polyline>`
 * sparkline in RemoteServer's MetricsCard: same compact footprint, but
 * with a gradient fill and a hover/latest value readout.
 */

const W = 240; // viewBox width
const H = 60; // viewBox height
const PAD = 4;

export function MiniTrend({
  values,
  color,
  formatValue,
  ariaLabel,
  id,
}: {
  /** Chronological sample values (>= 2 points required to draw). */
  values: number[];
  /** CSS color (token reference recommended), e.g. "var(--chart-cpu)". */
  color: string;
  /** Formats the hovered / latest value readout. */
  formatValue: (v: number) => string;
  /** Accessibility label. */
  ariaLabel: string;
  /** Unique id seed for the gradient def (must be unique per chart). */
  id: string;
}) {
  const [hoverIdx, setHoverIdx] = useState(-1);

  const n = values.length;
  const max = useMemo(() => Math.max(0, ...values), [values]);
  const vTop = max > 0 ? max : 1;

  const path = useMemo(() => {
    if (n < 2) return null;
    let line = "";
    values.forEach((v, i) => {
      const x = PAD + (i / (n - 1)) * (W - PAD * 2);
      const y = H - PAD - (Math.min(Math.max(0, v), vTop) / vTop) * (H - PAD * 2);
      line += `${i === 0 ? "M" : "L"}${x.toFixed(2)},${y.toFixed(2)}`;
    });
    const area = `${line}L${(W - PAD).toFixed(2)},${H - PAD}L${PAD},${H - PAD}Z`;
    return { line, area };
  }, [values, vTop, n]);

  if (!path) {
    return (
      <div
        aria-label={ariaLabel}
        className="flex h-10 items-center justify-center rounded-lg border border-dashed text-[10px] text-zinc-500"
        style={{ borderColor: "var(--chart-grid)" }}
      >
        采样中…
      </div>
    );
  }

  const shown = hoverIdx >= 0 ? values[hoverIdx] : values[n - 1];

  return (
    <div
      className="relative"
      onPointerMove={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        const frac = (e.clientX - rect.left) / Math.max(1, rect.width);
        setHoverIdx(Math.max(0, Math.min(n - 1, Math.round(frac * (n - 1)))));
      }}
      onPointerLeave={() => setHoverIdx(-1)}
      role="img"
      aria-label={ariaLabel}
    >
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="block h-10 w-full">
        <defs>
          <linearGradient id={`mini-grad-${id}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity={0.3} />
            <stop offset="100%" stopColor={color} stopOpacity={0.02} />
          </linearGradient>
        </defs>
        <path d={path.area} fill={`url(#mini-grad-${id})`} />
        <path
          d={path.line}
          fill="none"
          stroke={color}
          strokeWidth={1.5}
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      {/* hover readout: pinned top-right, shows the hovered (or latest) value */}
      <div className="pointer-events-none absolute -top-5 right-0 font-mono text-[10px] tabular-nums" style={{ color }}>
        {formatValue(shown)}
      </div>
    </div>
  );
}
