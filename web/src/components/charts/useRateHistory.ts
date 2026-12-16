import { useEffect, useRef, useState } from "react";

/**
 * Rolling rate-history buffer shared by all dashboard rate charts
 * (HYPE-114 M2-2). The 3-second dashboard poll provides fresh samples;
 * this hook keeps the last `windowMs` of (t, v) rows in a ref — with the
 * last value sticky-filled into gaps so a paused poll (laptop sleep, tab
 * in background, tunnel drop) shows a frozen curve instead of collapsing
 * to zero — and returns a re-rendered snapshot on every update tick.
 */
export function useRateHistory(
  up: number,
  down: number,
  windowMs = 5 * 60 * 1000,
): { up: { t: number; v: number }[]; down: { t: number; v: number }[]; fresh: boolean } {
  const buf = useRef<{ up: { t: number; v: number }[]; down: { t: number; v: number }[]; lastAt: number }>({
    up: [],
    down: [],
    lastAt: 0,
  });
  const [, setTick] = useState(0);
  const sample = useRef({ up, down });
  sample.current = { up, down };

  useEffect(() => {
    let alive = true;
    const step = () => {
      if (!alive) return;
      const b = buf.current;
      const now = Date.now();
      const { up: u, down: d } = sample.current;
      const sticky = now - b.lastAt < windowMs;
      if (b.lastAt > 0 && sticky) {
        b.up.push({ t: now, v: u });
        b.down.push({ t: now, v: d });
      } else {
        // fresh session (or long gap): restart the window
        b.up = [{ t: now, v: u }];
        b.down = [{ t: now, v: d }];
      }
      const cutoff = now - windowMs;
      while (b.up.length > 0 && b.up[0].t < cutoff) b.up.shift();
      while (b.down.length > 0 && b.down[0].t < cutoff) b.down.shift();
      b.lastAt = now;
      setTick((x) => x + 1);
    };
    step();
    const iv = setInterval(step, 3000);
    return () => {
      alive = false;
      clearInterval(iv);
    };
  }, [windowMs]);

  const b = buf.current;
  return { up: b.up, down: b.down, fresh: b.lastAt === 0 };
}
