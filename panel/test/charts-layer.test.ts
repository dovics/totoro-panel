import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Chart component guards (HYPE-114). Static source checks over web/src —
 * the web app has no test runner of its own, so they parse the chart
 * sources and assert wiring that a silent refactor could break:
 *
 *  1. LineChart / StackedBarChart consume hoverIndex from useChartHover
 *     (a local useState that is never written kills the tooltip without
 *     any typecheck or build error — it happened once already).
 *  2. Both chart wrappers expose data-cols so E2E probes and the hook's
 *     column math agree.
 *  3. Dashboard actually mounts the chart layer (realtime + 30d trend).
 */
const chartsDir = path.resolve(import.meta.dir, "../../web/src/components/charts");
const line = readFileSync(path.join(chartsDir, "LineChart.tsx"), "utf8");
const stacked = readFileSync(path.join(chartsDir, "StackedBarChart.tsx"), "utf8");
const mini = readFileSync(path.join(chartsDir, "MiniTrend.tsx"), "utf8");
const dashboard = readFileSync(path.resolve(import.meta.dir, "../../web/src/pages/Dashboard.tsx"), "utf8");

describe("charts layer (HYPE-114)", () => {
  test("LineChart/StackedBarChart bind hoverIndex from useChartHover, not a dead useState", () => {
    for (const [name, src] of [
      ["LineChart", line],
      ["StackedBarChart", stacked],
    ] as const) {
      // no local hover state left behind
      expect(src).not.toMatch(/const \[hoverIdx, setHoverIdx\] = useState\(-1\)/);
      // and the hook's value is consumed
      expect(src).toMatch(/const hoverIdx = hover\.hoverIndex;/);
      expect(name.length).toBeGreaterThan(0);
    }
  });

  test("chart wrappers carry data-cols for the hover column math", () => {
    expect(line).toMatch(/data-cols=\{n\}/);
    expect(stacked).toMatch(/data-cols=\{series\.length\}/);
  });

  test("MiniTrend keeps its own hover wiring (single-series readout)", () => {
    expect(mini).toMatch(/onPointerMove=/);
    expect(mini).toMatch(/setHoverIdx\(/);
  });

  test("dashboard mounts the realtime rate curve and the 30-day trend", () => {
    expect(dashboard).toMatch(/实时速率/);
    expect(dashboard).toMatch(/近 30 天流量趋势/);
    // two LineChart mounts (realtime + trend), fed from the chart layer
    expect(dashboard.match(/<LineChart/g)?.length).toBeGreaterThanOrEqual(2);
    expect(dashboard).toMatch(/useRateHistory\(/);
  });
});
