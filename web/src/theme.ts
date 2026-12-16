import { useCallback, useEffect, useState } from "react";

/**
 * HYPE-113 M1-2 — three-state theme runtime: 亮 / 暗 / 跟随系统.
 *
 * Persistence: localStorage key "totoro.theme" = "light" | "dark" | "system"
 * (missing key = "system"). index.html presets the <html> class with the same
 * logic before first paint; this module keeps it in sync afterwards.
 *
 * CSS side: index.css flips the whole zinc palette under `.light`; the
 * `dark` class only pins color-scheme when a system preference would
 * otherwise disagree.
 */

export type ThemeChoice = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "totoro.theme";

export function readStoredTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

export function systemTheme(): ResolvedTheme {
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function resolveTheme(choice: ThemeChoice): ResolvedTheme {
  return choice === "system" ? systemTheme() : choice;
}

/** Apply a resolved theme onto <html> (idempotent). */
export function applyThemeClass(theme: ResolvedTheme): void {
  const root = document.documentElement;
  root.classList.toggle("light", theme === "light");
  root.classList.toggle("dark", theme === "dark");
}

/** Same-tab subscribers: HYPE-115 M3-1 top-bar switcher mirrors Settings edits. */
type ThemeListener = () => void;
const themeListeners = new Set<ThemeListener>();

function notifyThemeListeners(): void {
  for (const l of themeListeners) l();
}

export function useTheme(): {
  choice: ThemeChoice;
  resolved: ResolvedTheme;
  setChoice: (c: ThemeChoice) => void;
  /** Cycle for the sidebar button: system → light → dark → system. */
  cycle: () => void;
} {
  const [choice, setChoiceState] = useState<ThemeChoice>(readStoredTheme);
  const [resolved, setResolved] = useState<ResolvedTheme>(() => resolveTheme(readStoredTheme()));

  // Same-tab sync: another surface (Settings card, top bar) changed the theme.
  useEffect(() => {
    const l: ThemeListener = () => {
      setChoiceState(readStoredTheme());
      setResolved(resolveTheme(readStoredTheme()));
    };
    themeListeners.add(l);
    return () => {
      themeListeners.delete(l);
    };
  }, []);

  // React to OS-level flips while in 跟随系统 mode.
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = () => {
      if (readStoredTheme() === "system") {
        const next = systemTheme();
        setResolved(next);
        applyThemeClass(next);
      }
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Cross-tab sync.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== THEME_STORAGE_KEY) return;
      const next = readStoredTheme();
      setChoiceState(next);
      const r = resolveTheme(next);
      setResolved(r);
      applyThemeClass(r);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const setChoice = useCallback((c: ThemeChoice) => {
    setChoiceState(c);
    try {
      if (c === "system") localStorage.removeItem(THEME_STORAGE_KEY);
      else localStorage.setItem(THEME_STORAGE_KEY, c);
    } catch {
      /* storage unavailable — theme still applies for this session */
    }
    const r = resolveTheme(c);
    setResolved(r);
    applyThemeClass(r);
    notifyThemeListeners();
  }, []);

  const cycle = useCallback(() => {
    const order: ThemeChoice[] = ["system", "light", "dark"];
    setChoice(order[(order.indexOf(readStoredTheme()) + 1) % order.length]);
  }, [setChoice]);

  return { choice, resolved, setChoice, cycle };
}

/** Static labels for the toggle entry points (HYPE-91: no emoji glyphs). */
export const THEME_LABELS: Record<ThemeChoice, string> = {
  light: "亮色",
  dark: "暗色",
  system: "跟随系统",
};

/** Theme options in display order, shared by the Settings card and the login switcher. */
export const THEME_OPTIONS: { key: ThemeChoice; label: string }[] = [
  { key: "system", label: THEME_LABELS.system },
  { key: "light", label: THEME_LABELS.light },
  { key: "dark", label: THEME_LABELS.dark },
];
