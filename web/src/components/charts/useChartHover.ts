import { useEffect, useMemo, useRef, useState } from "react";

/**
 * Pointer/hover state machine shared by LineChart and StackedBarChart
 * (HYPE-114 M2-1). Works for both mouse and touch:
 *
 * - pointermove snaps to the nearest column (or bar) index;
 * - pointerdown pins the tooltip on touch screens (a finger never "hovers");
 * - pointerup / leaving the plot clears it.
 *
 * The wrapper div carries `data-cols="<n>"`; this hook converts the pointer's
 * horizontal fraction into a column index. Everything tooltip-shaped is
 * derived from that single number during render.
 */
export function useChartHover(cols: number): {
  ref: React.RefObject<HTMLDivElement | null>;
  /** Hovered column index, or -1 when nothing is hovered. */
  hoverIndex: number;
  /** Spread onto the SVG's wrapper element. */
  handlers: {
    onPointerMove: (e: React.PointerEvent) => void;
    onPointerDown: (e: React.PointerEvent) => void;
    onPointerUp: (e: React.PointerEvent) => void;
    onPointerLeave: (e: React.PointerEvent) => void;
  };
  clear: () => void;
} {
  const ref = useRef<HTMLDivElement | null>(null);
  const [hoverIndex, setHoverIndex] = useState(-1);
  const pinned = useRef(false);

  // release a touch pin whenever the finger comes up anywhere
  useEffect(() => {
    const up = () => {
      pinned.current = false;
    };
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, []);

  const clear = useRef(() => setHoverIndex(-1)).current;

  const handlers = useMemo(
    () => ({
      onPointerMove: (e: React.PointerEvent) => {
        if (e.pointerType === "touch" && !pinned.current) return;
        if (cols <= 0) return;
        const el = e.currentTarget as HTMLElement;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0) return;
        const x = (e.clientX - rect.left) / rect.width;
        if (x < 0 || x > 1) {
          if (!pinned.current) setHoverIndex(-1);
          return;
        }
        setHoverIndex(Math.max(0, Math.min(cols - 1, Math.round(x * cols - 0.5))));
      },
      onPointerDown: (e: React.PointerEvent) => {
        if (e.pointerType !== "touch") return;
        pinned.current = true;
        (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
      },
      onPointerUp: () => {
        pinned.current = false;
      },
      onPointerLeave: () => {
        if (!pinned.current) setHoverIndex(-1);
      },
    }),
    [cols],
  );

  return { ref, hoverIndex, handlers, clear };
}
