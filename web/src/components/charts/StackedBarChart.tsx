import { fmtBytes } from "../../pages/LiveConnections";
import { dayLabel } from "./types";
import { useChartHover } from "./useChartHover";

/**
 * StackedBarChart — stacked up/down daily bars with hover tooltip
 * (HYPE-114 M2-1). This is the rewritten kernel of the Traffic page's
 * old <svg><title>-tooltip DailyChart: props unchanged, visuals upgraded
 * (gridlines, x tick labels inside the plot, real tooltip).
 *
 * Zero dependencies; colors read the token layer (`tokens.css`).
 */

const W = 720; // viewBox width
const H = 200; // viewBox height
const PAD = { l: 46, r: 10, t: 10, b: 18 };
const PLOT_W = W - PAD.l - PAD.r;
const PLOT_H = H - PAD.t - PAD.b;

export function StackedBarChart({
  series,
  height = 200,
  emptyText = "暂无数据",
}: {
  /** One row per day, in chronological order. */
  series: { day: string; upBytes: number; downBytes: number }[];
  height?: number;
  emptyText?: string;
}) {
  // HYPE-114: consume hoverIndex from the hook directly — a separate
  // useState here would never be written, killing the tooltip.
  const hover = useChartHover(series.length);
  const hoverIdx = hover.hoverIndex;

  const max = Math.max(1, ...series.map((p) => p.upBytes + p.downBytes));
  const barW = PLOT_W / Math.max(series.length, 1);
  const xAt = (i: number) => PAD.l + i * barW;
  const yAt = (v: number) => PAD.t + PLOT_H - (v / max) * PLOT_H;

  const hasAny = series.some((p) => p.upBytes + p.downBytes > 0);
  if (!hasAny) {
    return (
      <div
        className="flex items-center justify-center rounded-lg border border-dashed text-sm text-zinc-500"
        style={{ height, borderColor: "var(--chart-grid)" }}
      >
        {emptyText}
      </div>
    );
  }

  const barInner = Math.min(barW * 0.72, 18);

  // x tick labels: ~10 labels for 30+ columns, every column below that
  const tickEvery = series.length > 10 ? Math.ceil(series.length / 10) : 1;

  return (
    <div className="min-w-0">
      <div
        className="relative select-none"
        style={{ touchAction: "pan-y" }}
        data-cols={series.length}
        onPointerMove={hover.handlers.onPointerMove}
        onPointerDown={hover.handlers.onPointerDown}
        onPointerUp={hover.handlers.onPointerUp}
        onPointerLeave={hover.handlers.onPointerLeave}
      >
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="block w-full" style={{ height }}>
          {/* y grid */}
          {[0.25, 0.5, 0.75, 1].map((f) => (
            <line
              key={f}
              x1={PAD.l}
              x2={W - PAD.r}
              y1={PAD.t + PLOT_H * f}
              y2={PAD.t + PLOT_H * f}
              stroke="var(--chart-grid)"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          ))}

          {series.map((p, i) => {
            const total = p.upBytes + p.downBytes;
            const hTotal = (total / max) * PLOT_H;
            const hDown = (p.downBytes / max) * PLOT_H;
            const hUp = hTotal - hDown;
            const x = xAt(i) + (barW - barInner) / 2;
            const hovered = i === hoverIdx;
            return (
              <g key={p.day}>
                {/* column highlight for the hovered bar */}
                {hovered && (
                  <rect
                    x={xAt(i)}
                    y={PAD.t}
                    width={barW}
                    height={PLOT_H}
                    fill="var(--chart-cursor)"
                    opacity={0.12}
                  />
                )}
                {hDown > 0 && (
                  <rect x={x} y={PAD.t + PLOT_H - hDown} width={barInner} height={hDown} fill="var(--chart-down)" opacity={0.9} />
                )}
                {hUp > 0 && (
                  <rect x={x} y={PAD.t + PLOT_H - hTotal} width={barInner} height={hUp} fill="var(--chart-up)" opacity={0.9} />
                )}
                {total === 0 && (
                  <rect x={x} y={PAD.t + PLOT_H - 2} width={barInner} height={2} fill="var(--chart-zero)" />
                )}
              </g>
              );
          })}

          {/* hover cursor line */}
          {hoverIdx >= 0 && (
            <line
              x1={xAt(hoverIdx) + barW / 2}
              x2={xAt(hoverIdx) + barW / 2}
              y1={PAD.t}
              y2={PAD.t + PLOT_H}
              stroke="var(--chart-cursor)"
              strokeDasharray="3 3"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>

        {/* tooltip */}
        {hoverIdx >= 0 && series[hoverIdx] && (
          <div className="pointer-events-none absolute inset-0">
            <div
              className="absolute top-1 z-10 min-w-36 rounded-lg border bg-zinc-950/95 px-2.5 py-1.5 text-xs shadow-lg backdrop-blur"
              style={{
                left: `${((xAt(hoverIdx) + barW / 2) / W) * 100}%`,
                transform: hoverIdx / series.length > 0.72 ? "translateX(calc(-100% - 10px))" : "translateX(10px)",
                borderColor: "var(--chart-grid)",
                color: "var(--chart-legend)",
              }}
            >
              <div className="mb-0.5 font-mono text-[10px]" style={{ color: "var(--chart-axis)" }}>
                {series[hoverIdx].day}
              </div>
              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span className="inline-block size-2 rounded-sm" style={{ background: "var(--chart-up)" }} />
                <span>上传</span>
                <b className="ml-auto pl-3 font-mono text-zinc-100">{fmtBytes(series[hoverIdx].upBytes)}</b>
              </div>
              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span className="inline-block size-2 rounded-sm" style={{ background: "var(--chart-down)" }} />
                <span>下载</span>
                <b className="ml-auto pl-3 font-mono text-zinc-100">{fmtBytes(series[hoverIdx].downBytes)}</b>
              </div>
              <div className="mt-0.5 flex items-center gap-1.5 border-t pt-0.5 whitespace-nowrap" style={{ borderColor: "var(--chart-grid)" }}>
                <span>合计</span>
                <b className="ml-auto pl-3 font-mono text-zinc-100">{fmtBytes(series[hoverIdx].upBytes + series[hoverIdx].downBytes)}</b>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* x tick labels */}
      <div className="relative h-4" style={{ marginLeft: `${(PAD.l / W) * 100}%`, marginRight: `${(PAD.r / W) * 100}%` }}>
        {series.map((p, i) =>
          i % tickEvery === 0 || i === series.length - 1 ? (
            <span
              key={p.day}
              className="absolute -translate-x-1/2 whitespace-nowrap font-mono text-[10px]"
              style={{ left: `${(i / Math.max(1, series.length - 1)) * 100}%`, color: "var(--chart-axis)" }}
            >
              {dayLabel(p.day)}
            </span>
          ) : null,
        )}
      </div>

      {/* legend + peak */}
      <div className="mt-1 flex items-center gap-4 text-xs" style={{ color: "var(--chart-legend)" }}>
        <span className="flex items-center gap-1">
          <span className="inline-block size-2 rounded-sm" style={{ background: "var(--chart-up)" }} /> 上传
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block size-2 rounded-sm" style={{ background: "var(--chart-down)" }} /> 下载
        </span>
        <span className="ml-auto" style={{ color: "var(--chart-axis)" }}>峰值 {fmtBytes(max)}</span>
      </div>
    </div>
  );
}
