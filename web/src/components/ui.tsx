import { createContext, useCallback, useContext, useEffect, useState } from "react";

/**
 * HYPE-116 M4-2 — basic UI kit: ConfirmDialog, toast(), Skeleton.
 *
 * - `useConfirm()` returns `confirm(opts) => Promise<boolean>` plus the
 *   `<ConfirmHost/>` element that must be rendered once at the app root.
 *   It replaces the native window.confirm scattered across 10+ files; the
 *   confirm button turns red for destructive actions (tone: "danger").
 * - `toast()` fires a transient corner notification; the host is part of
 *   <ConfirmHost/> so pages need no local wiring.
 */

// ---------------------------------------------------------------- toast ---

type ToastKind = "ok" | "err" | "info";
type ToastItem = { id: number; kind: ToastKind; text: string };

const TOAST_CLS: Record<ToastKind, string> = {
  ok: "border-emerald-800/60 bg-emerald-950/80 text-emerald-300",
  err: "border-red-900/60 bg-red-950/80 text-red-300",
  info: "border-zinc-700 bg-zinc-900/95 text-zinc-200",
};

const TOAST_MARK: Record<ToastKind, string> = { ok: "成功", err: "失败", info: "提示" };

let nextToastId = 1;
let pushToastImpl: ((t: Omit<ToastItem, "id">) => void) | null = null;

/** Fire a transient toast (top-right corner, auto-dismisses). */
export function toast(text: string, kind: ToastKind = "ok") {
  pushToastImpl?.({ kind, text });
}

export function ToastHost() {
  const [items, setItems] = useState<ToastItem[]>([]);

  useEffect(() => {
    pushToastImpl = (t) => {
      const id = nextToastId++;
      setItems((cur) => [...cur, { ...t, id }]);
      setTimeout(() => setItems((cur) => cur.filter((x) => x.id !== id)), 3200);
    };
    return () => {
      pushToastImpl = null;
    };
  }, []);

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed right-3 top-3 z-[70] flex w-80 max-w-[calc(100vw-1.5rem)] flex-col gap-2"
    >
      {items.map((t) => (
        <div
          key={t.id}
          role="status"
          className={`pointer-events-auto flex items-start gap-2 rounded-lg border px-3 py-2 text-sm shadow-lg ${TOAST_CLS[t.kind]}`}
        >
          <span className="sr-only">{TOAST_MARK[t.kind]}：</span>
          <span className="break-all">{t.text}</span>
        </div>
      ))}
    </div>
  );
}

// -------------------------------------------------------- confirm box ---

export type ConfirmOptions = {
  title: string;
  /** What will happen — consequences included; shown under the title. */
  message: string;
  /** Primary button label; defaults to 确认. */
  confirmLabel?: string;
  /** "danger" paints the confirm button red; defaults to neutral primary. */
  tone?: "danger" | "default";
  /** Optional extra safeguard: user must type this exact word to proceed. */
  requireText?: string;
  requireTextHint?: string;
};

type ConfirmState = ConfirmOptions & {
  resolve: (ok: boolean) => void;
};

const ConfirmCtx = createContext<(opts: ConfirmOptions) => Promise<boolean>>(async () => false);

/** Returns an awaitable confirm() bound to the app-level ConfirmHost. */
export function useConfirm() {
  return useContext(ConfirmCtx);
}

export function ConfirmHost() {
  const [state, setState] = useState<ConfirmState | null>(null);
  const [typed, setTyped] = useState("");

  const confirm = useCallback((opts: ConfirmOptions) => {
    setTyped("");
    return new Promise<boolean>((resolve) => setState({ ...opts, resolve }));
  }, []);

  const close = (ok: boolean) => {
    state?.resolve(ok);
    setState(null);
  };

  const blocked = !!state?.requireText && typed !== state.requireText;
  const danger = state?.tone === "danger";

  return (
    <ConfirmCtx.Provider value={confirm}>
      <ToastHost />
      {state && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
          onClick={() => close(false)}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-label={state.title}
            className="card w-full max-w-md space-y-3 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-sm font-semibold text-zinc-100">{state.title}</h2>
            <p className="break-all text-sm text-zinc-400">{state.message}</p>
            {state.requireText && (
              <div>
                <label className="label">
                  {state.requireTextHint ?? `输入「${state.requireText}」以确认`}
                </label>
                <input className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus />
              </div>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <button className="btn-ghost" onClick={() => close(false)}>
                取消
              </button>
              <button
                className={danger ? "btn-danger" : "btn-primary"}
                disabled={blocked}
                onClick={() => close(true)}
              >
                {state.confirmLabel ?? "确认"}
              </button>
            </div>
          </div>
        </div>
      )}
    </ConfirmCtx.Provider>
  );
}

/** Skeleton shimmer line/card for loading states (replaces 裸「加载中…」). */
export function Skeleton({ className = "" }: { className?: string }) {
  return <div className={`animate-pulse rounded-lg bg-zinc-800 ${className}`} aria-hidden />;
}

/** Empty state: muted hint plus an optional action (e.g. 新建). */
export function EmptyState({
  title,
  hint,
  action,
  bare = false,
}: {
  title: string;
  hint?: string;
  action?: { label: string; onClick: () => void };
  /** Skip the outer `.card` chrome when nested inside an existing card. */
  bare?: boolean;
}) {
  return (
    <div
      className={`${bare ? "" : "card "}flex flex-col items-center justify-center gap-2 py-10 text-center`}
    >
      <div className="text-sm text-zinc-300">{title}</div>
      {hint && <p className="max-w-md text-xs text-zinc-500">{hint}</p>}
      {action && (
        <button className="btn-primary mt-2" onClick={action.onClick}>
          {action.label}
        </button>
      )}
    </div>
  );
}
