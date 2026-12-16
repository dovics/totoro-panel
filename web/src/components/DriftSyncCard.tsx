import { useCallback, useEffect, useState } from "react";
import { api, type ServerDrift } from "../api";
import { IconCheck, IconWarn } from "./icons";

export type SyncResult = { ok: boolean; text: string };

/**
 * HYPE-109: drift notice + one-click sync for a single server's detail page.
 *
 * Shows the drift summary (which credentials changed after the last
 * successful deploy) with a 「一键同步下发」 button that reuses the HYPE-99
 * re-deploy pipeline (`POST /api/servers/:id/sync-config`): re-push the
 * current expected config, restart the server's sing-box, then re-run drift
 * detection so the flag reflects the fresh state. In-progress / success /
 * failure feedback is inline; the operation is audit-logged server-side.
 */
export function DriftSyncCard({
  serverId,
  onSynced,
}: {
  serverId: string;
  onSynced?: () => void;
}) {
  const [drift, setDrift] = useState<ServerDrift | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [result, setResult] = useState<SyncResult | null>(null);

  const load = useCallback(() => {
    api.configDrift().then(
      (r) => {
        setDrift(r.servers.find((d) => d.serverId === serverId) ?? null);
        setLoaded(true);
      },
      () => setLoaded(true),
    );
  }, [serverId]);

  useEffect(() => {
    load();
  }, [load]);

  const doSync = async () => {
    setSyncing(true);
    setResult(null);
    try {
      const r = await api.syncConfig(serverId);
      // Re-run drift detection so the notice reflects the fresh state.
      const after = await api.configDrift();
      const now = after.servers.find((d) => d.serverId === serverId) ?? null;
      setDrift(now);
      if (r.ok) {
        setResult({
          ok: true,
          text:
            `同步下发成功，配置已在服务器生效${r.revision ? `（快照 r${r.revision}）` : ""}` +
            `${r.warnings.length ? `，警告：${r.warnings.join("；")}` : ""}` +
            (now?.drifted ? "；注意：漂移检测仍未清零，可能有凭证在同步期间再次变更。" : ""),
        });
        onSynced?.();
      } else {
        setResult({ ok: false, text: r.error ?? "同步下发失败" });
      }
    } catch (err) {
      setResult({ ok: false, text: (err as Error).message || "同步下发失败" });
      // refresh the drift view anyway — the state may have moved
      load();
    } finally {
      setSyncing(false);
    }
  };

  if (!loaded) return null;

  // Nothing to show while in sync and no previous attempt to report.
  if (!drift?.drifted && !result) return null;

  return (
    <div className={`card ${drift?.drifted ? "border-red-900/60 bg-red-950/20" : ""}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className={`flex items-center gap-1.5 text-sm font-medium ${drift?.drifted ? "text-red-300" : "text-emerald-400"}`}>
            {/* HYPE-116 M4-3: inline SVG icons (was ✓ / ⚠ text glyphs). */}
            {drift?.drifted ? (
              <>
                <IconWarn className="h-3.5 w-3.5 shrink-0" />
                配置滞后：服务器上的配置可能落后于面板最新凭证
              </>
            ) : (
              <>
                <IconCheck className="h-3.5 w-3.5 shrink-0" />
                配置已同步
              </>
            )}
          </div>
          {drift?.drifted ? (
            <p className="mt-1 text-xs text-red-400/80">
              以下节点的用户凭证在最近一次成功下发之后又被修改，正在运行的 sing-box
              可能仍持有旧凭证，代理链路会认证失败：
              <span className="font-mono text-red-300">
                {drift.affectedTags.length ? drift.affectedTags.join("、") : "-"}
              </span>
              ；凭证变更时间{" "}
              {drift.lastCredentialChange
                ? new Date(drift.lastCredentialChange).toLocaleString("zh-CN", { hour12: false })
                : "-"}
              {drift.lastAppliedAt
                ? `，最后成功下发 ${new Date(drift.lastAppliedAt).toLocaleString("zh-CN", { hour12: false })}`
                : "，该服务器从未成功下发过配置"}
              。
            </p>
          ) : (
            <p className="mt-1 text-xs text-emerald-400/70">
              服务器配置与面板当前凭证一致。
            </p>
          )}
        </div>
        <button className="btn-primary shrink-0" onClick={doSync} disabled={syncing}>
          {syncing ? "同步下发中…" : "一键同步下发"}
        </button>
      </div>
      {result && (
        <p
          className={`mt-2 break-all text-xs ${result.ok ? "text-emerald-400" : "text-red-400"}`}
        >
          {result.text}
        </p>
      )}
    </div>
  );
}
