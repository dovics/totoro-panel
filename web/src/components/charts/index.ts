/**
 * Lightweight SVG chart kit (HYPE-114 M2-1) — zero runtime dependencies.
 *
 * - `LineChart`      line/area curves with tooltip, used by the dashboard
 * - `StackedBarChart` stacked up/down daily bars, replaces the Traffic
 *                     page's hand-rolled `<svg><title>` DailyChart
 * - `useRateHistory`  rolling (t, v) buffer for realtime rate curves
 */
export { LineChart, niceTicks } from "./LineChart";
export { StackedBarChart } from "./StackedBarChart";
export { MiniTrend } from "./MiniTrend";
export { useRateHistory } from "./useRateHistory";
export type { Series, SeriesPoint } from "./types";
export { dayLabel, fmtAxisRate } from "./types";
import "./tokens.css";
