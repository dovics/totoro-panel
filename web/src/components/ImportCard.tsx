import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type ImportPlan, type ImportPlanInbound, type ImportPreviewReply } from "../api";
import { IconCheck, IconCross, IconWarn } from "./icons";

/**
 * Remote config import (HYPE-97): read the live /etc/sing-box/config.json
 * from the server, classify every inbound green/yellow/red, let the member
 * pick what to import (skip users, rename tags), then confirm + optionally
 * deploy. Credentials are preserved verbatim — existing share links keep
 * working; the preview only ever shows masked values.
 */

const LEVEL_STYLES: Record<string, string> = {
  ok: "border-emerald-800/60 bg-emerald-950/20",
  warn: "border-amber-800/60 bg-amber-950/20",
  unsupported: "border-red-900/60 bg-red-950/30",
};
const LEVEL_BADGE: Record<string, string> = {
  ok: "badge-green",
  warn: "badge-amber",
  unsupported: "badge-red",
};
const LEVEL_LABEL: Record<string, string> = {
  ok: "可导入",
  warn: "可导入（需确认）",
  unsupported: "无法映射",
};

type Confirmed = {
  importedInboundIds: string[];
  importedUsernames: string[];
  skippedUsers: string[];
  steps: { step: string; ok: boolean; detail: string }[];
};

export function ImportCard({ serverId, onImported }: { serverId: string; onImported?: () => void }) {
  const [phase, setPhase] = useState<"idle" | "loading" | "review" | "confirming" | "done">("idle");
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  const [expiresAt, setExpiresAt] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [tagRenames, setTagRenames] = useState<Record<string, string>>({});
  const [skipUsers, setSkipUsers] = useState<Set<string>>(new Set());
  const [deployAfter, setDeployAfter] = useState(true);
  const [confirmed, setConfirmed] = useState<Confirmed | null>(null);
  const [deployResult, setDeployResult] = useState<{ ok: boolean; text: string } | null>(null);

  const reset = useCallback(() => {
    setPhase("idle");
    setPreviewId(null);
    setPlan(null);
    setError(null);
    setSelected(new Set());
    setTagRenames({});
    setSkipUsers(new Set());
    setConfirmed(null);
    setDeployResult(null);
  }, []);

  const doPreview = useCallback(async () => {
    setPhase("loading");
    setError(null);
    setConfirmed(null);
    setDeployResult(null);
    try {
      const r = await api.importPreview(serverId);
      setPreviewId(r.previewId);
      setPlan(r.plan);
      setExpiresAt(r.expiresAt);
      setSelected(new Set(r.plan.inbounds.map((i) => i.index)));
      setTagRenames({});
      setSkipUsers(new Set());
      setPhase("review");
    } catch (e) {
      setError((e as Error).message || "读取远端配置失败");
      setPhase("idle");
    }
  }, [serverId]);

  // preview TTL countdown -> back to idle when expired
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (phase !== "review") return;
    const t = setInterval(() => {
      setNow(Date.now());
      if (expiresAt && Date.now() > expiresAt) {
        setError("导入预览已过期，请重新读取");
        setPhase("idle");
      }
    }, 1000);
    return () => clearInterval(t);
  }, [phase, expiresAt]);

  const remainingSec = expiresAt ? Math.max(0, Math.round((expiresAt - now) / 1000)) : 0;

  const doConfirm = async () => {
    if (!previewId || !plan) return;
    setPhase("confirming");
    setError(null);
    try {
      const r = await api.importConfirm(serverId, {
        previewId,
        importInboundIndexes: [...selected],
        skipUsernames: [...skipUsers],
        tagRenames,
      });
      if (!r.ok) {
        setError(r.error ?? "导入失败");
        setPhase("review");
        return;
      }
      setConfirmed({
        importedInboundIds: r.importedInboundIds,
        importedUsernames: r.importedUsernames,
        skippedUsers: r.skippedUsers,
        steps: r.steps,
      });
      setPhase("done");
      onImported?.();
      if (deployAfter) void doDeploy();
    } catch (e) {
      setError((e as Error).message || "导入失败");
      setPhase("review");
    }
  };

  const doDeploy = async () => {
    try {
      const r = await api.importDeploy(serverId);
      setDeployResult(
        r.ok
          ? { ok: true, text: `已部署到服务器并重启 sing-box${r.revision ? `（快照 r${r.revision}）` : ""}` }
          : { ok: false, text: `部署失败（${r.stage ?? "ssh"}）：${r.error ?? "未知错误"}` },
      );
    } catch (e) {
      setDeployResult({ ok: false, text: (e as Error).message || "部署失败" });
    }
  };

  if (phase === "idle" || phase === "loading") {
    return (
      <div className="card">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-medium text-zinc-300">导入现有配置</h3>
            <p className="mt-1 text-xs text-zinc-500">
              读取服务器上的 /etc/sing-box/config.json，自动识别 VLESS+Reality / Hysteria2
              入站与用户凭证（凭证原样保留，现有分享链接继续可用）。shadowsocks 等其它协议会列出但不会导入。
            </p>
            {error && <p className="mt-2 text-xs text-red-400">{error}</p>}
          </div>
          <button className="btn-primary" onClick={doPreview} disabled={phase === "loading"}>
            {phase === "loading" ? "读取中…" : "读取远端配置并生成预览"}
          </button>
        </div>
      </div>
    );
  }

  if (phase === "done" && confirmed) {
    return (
      <div className="card">
        <h3 className="text-sm font-medium text-zinc-300">导入完成</h3>
        <ul className="mt-2 space-y-1 text-xs">
          {confirmed.steps.map((s, i) => (
            <li key={i} className={`flex items-center gap-1.5 ${s.ok ? "text-emerald-400" : "text-red-400"}`}>
              {/* HYPE-116 M4-3: inline SVG icons (was ✓ / ✗ text glyphs). */}
              {s.ok ? <IconCheck className="h-3 w-3 shrink-0" /> : <IconCross className="h-3 w-3 shrink-0" />}
              {s.detail}
            </li>
          ))}
        </ul>
        {deployResult && (
          <p className={`mt-3 text-xs ${deployResult.ok ? "text-emerald-400" : "text-red-400"}`}>
            {deployResult.text}
          </p>
        )}
        <div className="mt-3 flex gap-2">
          {!deployAfter && !deployResult && (
            <button className="btn-primary" onClick={doDeploy}>
              立即部署到服务器
            </button>
          )}
          <button className="btn-ghost" onClick={reset}>
            关闭
          </button>
        </div>
      </div>
    );
  }

  if (!plan) return null;
  return (
    <ImportReview
      plan={plan}
      selected={selected}
      setSelected={setSelected}
      tagRenames={tagRenames}
      setTagRenames={setTagRenames}
      skipUsers={skipUsers}
      setSkipUsers={setSkipUsers}
      deployAfter={deployAfter}
      setDeployAfter={setDeployAfter}
      remainingSec={remainingSec}
      busy={phase === "confirming"}
      error={error}
      onCancel={reset}
      onConfirm={doConfirm}
    />
  );
}

function ImportReview(props: {
  plan: ImportPlan;
  selected: Set<number>;
  setSelected: (s: Set<number>) => void;
  tagRenames: Record<string, string>;
  setTagRenames: (r: Record<string, string>) => void;
  skipUsers: Set<string>;
  setSkipUsers: (s: Set<string>) => void;
  deployAfter: boolean;
  setDeployAfter: (v: boolean) => void;
  remainingSec: number;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { plan, selected, setSelected, tagRenames, setTagRenames, skipUsers, setSkipUsers, deployAfter, setDeployAfter, remainingSec, busy, error, onCancel, onConfirm } = props;

  const selectedCount = selected.size;
  const userCount = useMemo(
    () =>
      plan.inbounds
        .filter((i) => selected.has(i.index))
        .reduce((acc, i) => acc + i.users.filter((u) => !skipUsers.has(u.username)).length, 0),
    [plan, selected, skipUsers],
  );

  return (
    <div className="card space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-zinc-300">导入预览（凭证已脱敏，确认后原样写入）</h3>
          <p className="mt-1 text-xs text-zinc-500">
            勾选要导入的入站；不支持的协议不会导入，只列在下方备查。预览 {Math.floor(remainingSec / 60)}:
            {String(remainingSec % 60).padStart(2, "0")} 后过期。
          </p>
        </div>
        <div className="flex gap-2">
          <button className="btn-ghost" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button className="btn-primary" onClick={onConfirm} disabled={busy || selectedCount === 0}>
            {busy ? "导入中…" : `确认导入 ${selectedCount} 个入站 / ${userCount} 个用户绑定`}
          </button>
        </div>
      </div>

      {plan.managed.managed && (
        <div className="rounded-lg border border-sky-900/60 bg-sky-950/30 p-2.5 text-xs text-sky-300">
          检测到该服务器由本面板管理（{plan.managed.reason}）。通常无需导入，直接「生成并远程部署」即可；若仍要导入请确认下列各项。
        </div>
      )}
      {error && <p className="text-xs text-red-400">{error}</p>}

      <div className="space-y-3">
        {plan.inbounds.map((inb) => (
          <InboundReview
            key={inb.index}
            inb={inb}
            checked={selected.has(inb.index)}
            onToggle={() => {
              const next = new Set(selected);
              if (next.has(inb.index)) next.delete(inb.index);
              else next.add(inb.index);
              setSelected(next);
            }}
            tagRenames={tagRenames}
            setTagRenames={setTagRenames}
            skipUsers={skipUsers}
            setSkipUsers={setSkipUsers}
          />
        ))}
      </div>

      {plan.unmapped.length > 0 && (
        <div className={`rounded-lg border p-2.5 ${LEVEL_STYLES.unsupported}`}>
          <div className="text-xs font-medium text-red-300">以下内容不会导入（面板不支持，仅备查）</div>
          <ul className="mt-1.5 space-y-1 text-xs text-zinc-400">
            {plan.unmapped.map((u, i) => (
              <li key={i}>
                <span className="text-zinc-300">{u.name}</span> — {u.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      {plan.orphanUsers.length > 0 && (
        <div className={`rounded-lg border p-2.5 ${LEVEL_STYLES.warn}`}>
          <div className="text-xs font-medium text-amber-300">仅出现在不支持协议上的用户</div>
          <ul className="mt-1.5 space-y-1 text-xs text-zinc-400">
            {plan.orphanUsers.map((u, i) => (
              <li key={i}>
                <span className="text-zinc-300">{u.remoteName ?? "(未命名)"}</span> — {u.warnings.join("；")}
              </li>
            ))}
          </ul>
        </div>
      )}
      {plan.notes.map((n, i) => (
        <p key={i} className="text-xs text-zinc-500">
          {n}
        </p>
      ))}

      <label className="flex items-center gap-2 text-xs text-zinc-400">
        <input type="checkbox" checked={deployAfter} onChange={(e) => setDeployAfter(e.target.checked)} />
        导入后立即渲染并远程部署（推荐；失败不影响服务器现有配置）
      </label>
    </div>
  );
}

function InboundReview(props: {
  inb: ImportPlanInbound;
  checked: boolean;
  onToggle: () => void;
  tagRenames: Record<string, string>;
  setTagRenames: (r: Record<string, string>) => void;
  skipUsers: Set<string>;
  setSkipUsers: (s: Set<string>) => void;
}) {
  const { inb, checked, onToggle, tagRenames, setTagRenames, skipUsers, setSkipUsers } = props;
  const tagValue = tagRenames[inb.tag] ?? inb.tag;

  const detail = useMemo(() => {
    const c = inb.config as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof c.serverName === "string") parts.push(`SNI ${c.serverName}`);
    if (typeof c.realityPublicKey === "string") parts.push(`pbk ${c.realityPublicKey.slice(0, 8)}…`);
    if (Array.isArray(c.shortIds) && c.shortIds.length) parts.push(`shortId ×${c.shortIds.length}`);
    if (typeof c.obfsPassword === "string") parts.push(`obfs ***${String(c.obfsPassword).slice(-4)}`);
    if (typeof c.masquerade === "string") parts.push(`伪装 ${c.masquerade}`);
    if (c.tlsCert === "***PEM***") parts.push("TLS 证书（从服务器文件读取）");
    if (typeof c.tlsKey === "string" && c.tlsKey !== "***PEM***") parts.push(`TLS 私钥 ${c.tlsKey}`);
    return parts;
  }, [inb]);

  return (
    <div className={`rounded-lg border p-3 ${checked ? LEVEL_STYLES[inb.level] : "border-zinc-800 bg-zinc-900/40 opacity-60"}`}>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-sm text-zinc-200">
          <input type="checkbox" checked={checked} onChange={onToggle} />
          <span className="font-medium">{inb.tag}</span>
        </label>
        <span className={`${LEVEL_BADGE[inb.level] ?? "badge-gray"}`}>{LEVEL_LABEL[inb.level] ?? inb.level}</span>
        <span className="badge-gray">
          {inb.type === "vless" ? "VLESS+Reality" : "Hysteria2"} :{inb.listenPort}
        </span>
        {inb.originalTag !== inb.tag && <span className="text-xs text-amber-400">原标签「{inb.originalTag}」已改名</span>}
      </div>
      {detail.length > 0 && <p className="mt-1.5 font-mono text-xs text-zinc-500">{detail.join(" · ")}</p>}
      {inb.warnings.length > 0 && (
        <ul className="mt-1.5 space-y-0.5 text-xs text-amber-400">
          {inb.warnings.map((w, i) => (
            <li key={i} className="flex items-start gap-1">
              <IconWarn className="mt-0.5 h-3 w-3 shrink-0" />
              {w}
            </li>
          ))}
        </ul>
      )}
      {checked && (
        <div className="mt-2.5 space-y-2 border-t border-zinc-800 pt-2.5">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-zinc-500">标签</span>
            <input
              className="input w-full sm:w-44 py-1 text-xs"
              value={tagValue}
              onChange={(e) => setTagRenames({ ...tagRenames, [inb.tag]: e.target.value })}
            />
          </div>
          {inb.users.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs text-zinc-500">用户（取消勾选 = 不导入该用户）</div>
              {inb.users.map((u) => {
                const skipped = skipUsers.has(u.username);
                return (
                  <div key={u.username} className={`flex flex-wrap items-center gap-2 text-xs ${skipped ? "opacity-50" : ""}`}>
                    <label className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={!skipped}
                        onChange={() => {
                          const next = new Set(skipUsers);
                          if (next.has(u.username)) next.delete(u.username);
                          else next.add(u.username);
                          setSkipUsers(next);
                        }}
                      />
                      <span className="text-zinc-300">{u.username}</span>
                    </label>
                    {u.remoteName !== null && u.remoteName !== u.username && (
                      <span className="text-zinc-600">（远端名 {u.remoteName}）</span>
                    )}
                    <span className="font-mono text-zinc-600">
                      {u.uuid ? `uuid ${u.uuid}` : u.password ? `密码 ${u.password}` : "无凭证"}
                    </span>
                    {u.possiblePanelUser && <span className="badge-amber">疑似旧面板用户</span>}
                    {u.warnings.map((w, i) => (
                      <span key={i} className="inline-flex items-center gap-1 text-amber-400">
                        <IconWarn className="h-3 w-3 shrink-0" />
                        {w}
                      </span>
                    ))}
                  </div>
                );
              })}
            </div>
          )}
          {inb.users.length === 0 && <p className="text-xs text-amber-400">该入站没有用户，导入后在「订阅」页的用户区块绑定。</p>}
        </div>
      )}
    </div>
  );
}
