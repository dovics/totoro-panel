import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type CollectorState, type LogEntry, type LogStatusReply, type StoredLog } from "../../api";
import { fmtBytes } from "../../lib/format";
import { useConfirm } from "../../components/ui";

/** Inline busy indicator (replaces the 加载中… text inside buttons). */
function Spinner() {
  return (
    <svg className="inline h-3.5 w-3.5 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeOpacity="0.25" strokeWidth="4" />
      <path d="M22 12a10 10 0 0 0-10-10" stroke="currentColor" strokeWidth="4" strokeLinecap="round" />
    </svg>
  );
}

/**
 * Log viewer (M3-3, now the 日志 tab inside Settings): realtime sing-box log
 * tail over WS with history search (level / keyword / time range) and cursor
 * paging into the past. The tail keeps the newest lines pinned to the bottom
 * while paused mode freezes the view for reading.
 */

const LEVELS = ["debug", "info", "warn", "error"] as const;

const LEVEL_CLS: Record<string, string> = {
  debug: "text-zinc-500",
  info: "text-sky-300",
  warn: "text-amber-300",
  error: "text-red-400",
};

const COLLECTOR_BADGE: Record<CollectorState["status"], { cls: string; label: string }> = {
  idle: { cls: "badge-gray", label: "采集器空闲" },
  connecting: { cls: "badge-amber", label: "采集器连接中" },
  connected: { cls: "badge-green", label: "采集器已连接" },
  error: { cls: "badge-red", label: "采集器错误" },
};

function fmtTime(iso: string): string {
  return iso.replace("T", " ").slice(2, 19);
}

/** WS tail frame pushed by the panel (type:"log"). */
type LogFrame = { type: "log"; serverId: string; entry: LogEntry };

export default function LogsSection({ servers }: { servers: { id: string; name: string; type: string }[] }) {
  // HYPE-116 M4-2: native confirm() replaced by the shared ConfirmDialog.
  const confirm = useConfirm();
  const [serverId, setServerId] = useState<string>("");
  // HYPE-106: the local panel instance (id 'local') is prepended so its
  // logs stay selectable; the servers API only returns SSH rows now.
  const withLocal = [{ id: "local", name: "本地 sing-box", type: "local" }, ...servers];
  const activeId = serverId || withLocal[0].id;

  // tail state
  const [tail, setTail] = useState<StoredLog[]>([]);
  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const tailBoxRef = useRef<HTMLDivElement | null>(null);

  // collector/store status
  const [status, setStatus] = useState<LogStatusReply | null>(null);

  // history search
  const [levels, setLevels] = useState<string[]>([]);
  const [q, setQ] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [history, setHistory] = useState<StoredLog[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [loadOlder, setLoadOlder] = useState(false);

  const filtersActive = levels.length > 0 || q.trim() !== "" || from !== "" || to !== "";

  const runSearch = useCallback(async () => {
    if (!activeId) return;
    setSearching(true);
    try {
      if (!filtersActive) {
        setHistory(null);
      } else {
        const page = await api.logHistory(activeId, {
          level: levels.length ? levels : undefined,
          q: q.trim() || undefined,
          from: from ? new Date(from).toISOString() : undefined,
          to: to ? new Date(to).toISOString() : undefined,
          limit: 500,
        });
        setHistory(page.items);
      }
    } catch {
      setHistory([]);
    } finally {
      setSearching(false);
    }
  }, [activeId, filtersActive, levels, q, from, to]);

  // status poll (collector line counters move without log lines arriving here)
  useEffect(() => {
    if (!activeId) return;
    let alive = true;
    const poll = async () => {
      try {
        const s = await api.logStatus(activeId);
        if (alive) setStatus(s);
      } catch {
        /* transient */
      }
    };
    void poll();
    const t = setInterval(poll, 4000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [activeId]);

  // WS tail: server pushes {type:"log", entry} frames; ring replay paints on open.
  useEffect(() => {
    if (!activeId) return;
    setTail([]);
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/api/ws/logs/${encodeURIComponent(activeId)}`);
    ws.onmessage = (ev) => {
      try {
        const frame = JSON.parse(ev.data as string) as LogFrame;
        if (frame?.type !== "log") return;
        if (pausedRef.current) return;
        setTail((prev) => {
          const next = [...prev, { ...frame.entry, id: (prev.at(-1)?.id ?? 0) + 1 }];
          return next.length > 500 ? next.slice(next.length - 500) : next;
        });
      } catch {
        /* ignore bad frames */
      }
    };
    ws.onerror = () => ws.close();
    return () => {
      ws.close();
    };
  }, [activeId]);

  // keep the tail pinned to the newest line while running
  useEffect(() => {
    const box = tailBoxRef.current;
    if (box && !paused) box.scrollTop = box.scrollHeight;
  }, [tail, paused]);

  const collector = status?.collector ?? null;
  const badge = collector ? COLLECTOR_BADGE[collector.status] : { cls: "badge-gray", label: "采集器未运行" };

  const olderPage = useCallback(async () => {
    if (!activeId || !history?.length) return;
    const beforeId = history[0]?.id;
    if (!beforeId) return;
    setLoadOlder(true);
    try {
      const page = await api.logPage(activeId, {
        beforeId,
        level: levels.length ? levels : undefined,
        q: q.trim() || undefined,
        from: from ? new Date(from).toISOString() : undefined,
        to: to ? new Date(to).toISOString() : undefined,
        limit: 500,
      });
      setHistory((prev) => [...(page.items ?? []), ...(prev ?? [])]);
    } catch {
      /* transient */
    } finally {
      setLoadOlder(false);
    }
  }, [activeId, history, levels, q, from, to]);

  const setLevel = async (level: string) => {
    try {
      await api.setLogLevel(activeId, level);
      await pollStatusOnce(activeId, setStatus);
    } catch {
      /* route reports through the status poll */
    }
  };

  const toggleCollector = async () => {
    if (!activeId) return;
    try {
      if (collector?.running) await api.logCollectorStop(activeId);
      else await api.logCollectorStart(activeId);
      await pollStatusOnce(activeId, setStatus);
    } catch {
      /* transient */
    }
  };

  const prune = async () => {
    const ok = await confirm({
      title: "立即清理过期日志",
      message: "按保留策略立即清理过期日志？（SQL 记录 + 滚动文件）",
      confirmLabel: "清理",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await api.logPrune();
      await pollStatusOnce(activeId, setStatus);
    } catch {
      /* transient */
    }
  };

  const tailLines = useMemo(() => tail, [tail]);
  const shown = history ?? tailLines;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h2 className="text-sm font-medium text-zinc-300">日志查看</h2>
          <span className={badge.cls}>{badge.label}</span>
          {collector?.lastError && (
            <span className="truncate text-xs text-red-400" title={collector.lastError}>
              {collector.lastError}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select className="input w-full sm:w-52" value={activeId} onChange={(e) => setServerId(e.target.value)}>
            {withLocal.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <select
            className="input w-full sm:w-28"
            value={collector?.level ?? "info"}
            onChange={(e) => void setLevel(e.target.value)}
            title="sing-box 日志级别（保存后自动重新应用配置）"
          >
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                级别 {l}
              </option>
            ))}
          </select>
          <button className="btn-ghost" onClick={() => void toggleCollector()}>
            {collector?.running ? "停止采集" : "启动采集"}
          </button>
        </div>
      </div>

      {/* history filters */}
      <form
        className="card flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch();
        }}
      >
        <div>
          <span className="label">级别</span>
          <div className="flex gap-2 pt-1.5">
            {LEVELS.map((l) => (
              <label key={l} className="flex min-h-10 items-center gap-1.5 px-1 text-xs text-zinc-400">
                <input
                  type="checkbox"
                  checked={levels.includes(l)}
                  onChange={(e) =>
                    setLevels((prev) => (e.target.checked ? [...prev, l] : prev.filter((x) => x !== l)))
                  }
                />
                {l}
              </label>
            ))}
          </div>
        </div>
        <div>
          <span className="label">开始时间</span>
          <input className="input w-full sm:w-44" type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div>
          <span className="label">结束时间</span>
          <input className="input w-full sm:w-44" type="datetime-local" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        <div className="min-w-48 flex-1">
          <span className="label">关键字</span>
          <input
            className="input"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="匹配日志内容，如 inbound、error…"
          />
        </div>
        <button className="btn-primary" type="submit" disabled={searching}>
          {searching ? "查询中…" : "查询历史"}
        </button>
        <button
          className="btn-ghost"
          type="button"
          onClick={() => {
            setLevels([]);
            setQ("");
            setFrom("");
            setTo("");
            setHistory(null);
          }}
        >
          回到实时
        </button>
      </form>

      {/* stat strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="card">
          <div className="text-2xl font-semibold">{status?.store.rows ?? "-"}</div>
          <div className="mt-1 text-xs text-zinc-500">库内日志条数</div>
        </div>
        <div className="card">
          <div className="text-2xl font-semibold">{collector?.linesReceived ?? 0}</div>
          <div className="mt-1 text-xs text-zinc-500">累计采集行数</div>
        </div>
        <div className="card">
          <div className="text-2xl font-semibold">{status?.wsClients ?? 0}</div>
          <div className="mt-1 text-xs text-zinc-500">实时订阅（WS）</div>
        </div>
        <div className="card">
          <div className="text-2xl font-semibold">{status?.store.files.length ?? 0}</div>
          <div className="mt-1 text-xs text-zinc-500">
            滚动文件（共 {fmtBytes(status?.store.files.reduce((a, f) => a + f.bytes, 0) ?? 0)}）
          </div>
        </div>
      </div>

      {/* log view */}
      <div className="card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-3 py-2">
          <div className="text-xs text-zinc-500">
            {history !== null ? (
              <>
                历史检索结果：{shown.length} 条
                {history.length > 0 && (
                  <button className="ml-3 text-indigo-300 hover:text-indigo-200" disabled={loadOlder} onClick={() => void olderPage()}>
                    {loadOlder ? <Spinner /> : "加载更早"}
                  </button>
                )}
              </>
            ) : paused ? (
              "实时滚动已暂停"
            ) : (
              "实时滚动中（每行到达即显示）"
            )}
          </div>
          <div className="flex items-center gap-2">
            {!history && (
              <button className="btn-ghost text-xs" onClick={() => setPaused((p) => !p)}>
                {paused ? "▶ 继续滚动" : "⏸ 暂停滚动"}
              </button>
            )}
            <button className="btn-ghost text-xs text-red-400" onClick={() => void prune()} title="按保留策略立即清理过期日志">
              清理过期
            </button>
          </div>
        </div>
        <div ref={tailBoxRef} className="h-96 overflow-y-auto px-3 py-2 font-mono text-xs leading-5">
          {shown.length === 0 && (
            <div className="py-10 text-center text-zinc-500">
              {history !== null
                ? filtersActive
                  ? "没有匹配的日志。"
                  : "输入筛选条件后查询历史日志。"
                : "等待日志流…（采集器连接 sing-box /logs 后实时显示）"}
            </div>
          )}
          {shown.map((entry, i) => (
            <div key={`${entry.id}-${i}`} className="flex gap-2">
              <span className="shrink-0 text-zinc-600">{fmtTime(entry.ts)}</span>
              <span className={`w-12 shrink-0 ${LEVEL_CLS[entry.level] ?? "text-zinc-400"}`}>{entry.level}</span>
              <span className="break-all text-zinc-300">{entry.payload}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="card text-xs text-zinc-500">
        日志由面板通过监控隧道从 sing-box（Clash API /logs）持续采集，按天写入滚动文件并入库，
        默认保留 7 天（TOTORO_LOG_RETENTION_DAYS 可调）；「日志级别」会保存并重新应用 sing-box 配置（记录审计）。
      </div>
    </div>
  );
}

async function pollStatusOnce(
  id: string,
  setStatus: (s: LogStatusReply | null) => void,
): Promise<void> {
  try {
    setStatus(await api.logStatus(id));
  } catch {
    /* transient */
  }
}
