import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type SubFormat, type SubProfile, type SubRouteRule, type SubTokenRow } from "../api";
import UsersSection from "./Users";
import { useConfirm, toast, EmptyState } from "../components/ui";

/**
 * 订阅页 (HYPE-113) — 用户与订阅同页管理。
 *
 * 结构（自上而下）：
 *  1. 用户 — 用户 CRUD + 凭证/分享链接（原「用户」页整体迁入）
 *  2. 分流档案 — profile CRUD with an inline rule editor, presets and a
 *     sing-box preview rendered from the current rules
 *  3. 订阅 token — issue/rotate/revoke, QR, and per-token profile binding
 *
 * Hash: #/subs（规范地址）；旧地址 #/users、#/users/subs 由 App.tsx 重定向至此。
 */

const MATCH_LABELS: Record<SubRouteRule["match"], string> = {
  domain_suffix: "域名后缀",
  domain: "域名",
  domain_keyword: "域名关键字",
  ip_cidr: "IP 段",
  geosite: "Geosite",
  geoip: "GeoIP",
};

const OUTBOUND_LABELS: Record<SubRouteRule["outbound"], string> = {
  direct: "直连 DIRECT",
  PROXY: "代理 PROXY",
  block: "拦截 BLOCK",
};

const PRESETS: Record<string, { name: string; rules: SubRouteRule[]; finalOutbound: SubProfile["finalOutbound"]; options: SubProfile["options"] }> = {
  "cn-direct": {
    name: "国内直连 + 全局代理",
    rules: [{ match: "geosite", value: "cn", outbound: "direct" }],
    finalOutbound: "PROXY",
    options: { blockAds: false },
  },
  global: {
    name: "全局代理",
    rules: [],
    finalOutbound: "PROXY",
    options: { blockAds: false },
  },
  "cn-direct-adblock": {
    name: "绕过大陆 + 广告拦截",
    rules: [{ match: "geosite", value: "cn", outbound: "direct" }],
    finalOutbound: "PROXY",
    options: { blockAds: true },
  },
};

type DraftRule = SubRouteRule;

function emptyRule(): DraftRule {
  return { match: "domain_suffix", value: "", outbound: "direct" };
}

/** Build a small client-side sing-box route snippet for the preview card. */
function previewConfig(profile: { rules: SubRouteRule[]; finalOutbound: string; blockAds: boolean }, nodeCount: number): string {
  const rules: Record<string, unknown>[] = [
    { ip_is_private: true, outbound: "direct" },
    ...(profile.blockAds ? [{ rule_set: ["geosite-category-ads-all"], outbound: "block" }] : []),
    ...profile.rules.map((r) => ({
      [r.match === "ip_cidr" ? "ip_cidr" : r.match]: r.match === "ip_cidr" ? [r.value || "0.0.0.0/0"] : r.value || "…",
      outbound: r.outbound,
    })),
  ];
  const snippet = {
    route: {
      rules,
      rule_set: [
        ...(profile.rules.some((r) => r.match === "geosite" && r.value === "cn") || !profile.rules.length
          ? [{ tag: "geosite-cn", url: "…/geosite-cn.srs" }]
          : []),
        ...(profile.blockAds ? [{ tag: "geosite-category-ads-all", url: "…/geosite-category-ads-all.srs" }] : []),
      ],
      final: profile.finalOutbound,
    },
    outbounds: [
      ...(nodeCount ? [{ type: "selector", tag: "PROXY", note: `含 ${nodeCount} 个节点出站` }] : []),
      ...(profile.blockAds ? [{ type: "block", tag: "block" }] : []),
      { type: "direct", tag: "direct" },
    ],
  };
  return JSON.stringify(snippet, null, 2);
}

export default function SubsPage() {
  // HYPE-116 M4-2: native confirm() replaced by the shared ConfirmDialog; the
  // 2.5s inline success line becomes a toast.
  const confirm = useConfirm();
  const [profiles, setProfiles] = useState<SubProfile[]>([]);
  const [tokens, setTokens] = useState<SubTokenRow[]>([]);
  const [users, setUsers] = useState<{ id: string; username: string }[]>([]);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const [qrTokenId, setQrTokenId] = useState<string | null>(null);
  const [qrMode, setQrMode] = useState<"singbox" | "url">("singbox");
  const [qrUrl, setQrUrl] = useState("");
  const [qrError, setQrError] = useState("");

  // profile editor state
  const [editingId, setEditingId] = useState<string | null>(null); // null = new
  const [showEditor, setShowEditor] = useState(false);
  const [pName, setPName] = useState("");
  const [pRules, setPRules] = useState<DraftRule[]>([]);
  const [pFinal, setPFinal] = useState<SubProfile["finalOutbound"]>("PROXY");
  const [pBlockAds, setPBlockAds] = useState(false);
  const [pError, setPError] = useState("");
  const [preview, setPreview] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [pf, tk, us] = await Promise.all([
        api.subProfiles(),
        api.subTokens(),
        api.users(""), // "" = all instances
      ]);
      setProfiles(pf.profiles);
      setTokens(tk.tokens);
      setUsers(us.map((u) => ({ id: u.id, username: u.username })));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const profileName = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of profiles) m.set(p.id, p.name);
    return m;
  }, [profiles]);

  const flash = (text: string) => {
    toast(text, "ok");
  };

  // ---------- profile editor ----------

  const openNewProfile = () => {
    setEditingId(null);
    setPName("新分流档案");
    setPRules([{ match: "geosite", value: "cn", outbound: "direct" }]);
    setPFinal("PROXY");
    setPBlockAds(false);
    setPError("");
    setPreview(null);
    setShowEditor(true);
  };

  const openEditProfile = (p: SubProfile) => {
    setEditingId(p.id);
    setPName(p.name);
    setPRules(p.routeRules.map((r) => ({ ...r })));
    setPFinal(p.finalOutbound);
    setPBlockAds(p.options?.blockAds === true);
    setPError("");
    setPreview(null);
    setShowEditor(true);
  };

  const applyPreset = (key: string) => {
    const preset = PRESETS[key];
    if (!preset) return;
    setPName(preset.name);
    setPRules(preset.rules.map((r) => ({ ...r })));
    setPFinal(preset.finalOutbound);
    setPBlockAds(preset.options?.blockAds === true);
    setPError("");
  };

  const moveRule = (i: number, dir: -1 | 1) => {
    setPRules((prev) => {
      const next = [...prev];
      const j = i + dir;
      if (j < 0 || j >= next.length) return prev;
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  };

  const saveProfile = async () => {
    setPError("");
    const rules = pRules.filter((r) => r.value.trim() !== "");
    const body = {
      name: pName.trim() || "未命名档案",
      routeRules: rules,
      finalOutbound: pFinal,
      options: { blockAds: pBlockAds },
    };
    try {
      if (editingId) {
        await api.updateSubProfile(editingId, body);
        flash("分流档案已保存");
      } else {
        await api.createSubProfile(body);
        flash("分流档案已创建");
      }
      setShowEditor(false);
      refresh();
    } catch (e) {
      setPError((e as Error).message);
    }
  };

  const removeProfile = async (p: SubProfile) => {
    const who = p.tokenCount ? `（${p.tokenCount} 个订阅正在使用，删除后它们将回退默认档案）` : "";
    const ok = await confirm({
      title: `删除分流档案「${p.name}」`,
      message: `确认删除该分流档案${who}？`,
      confirmLabel: "删除",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await api.deleteSubProfile(p.id);
      flash("已删除");
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const resetBuiltin = async () => {
    const ok = await confirm({
      title: "恢复默认分流档案",
      message: "将内置默认档案恢复为出厂规则（国内直连 + 全局代理）？当前自定义规则会丢失。",
      confirmLabel: "恢复出厂规则",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await api.resetSubProfile("profile-default");
      flash("已恢复默认规则");
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const makeDefault = async (p: SubProfile) => {
    try {
      await api.updateSubProfile(p.id, { isDefault: true } as Partial<SubProfile>);
      flash(`「${p.name}」已设为默认档案`);
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const doPreview = () => {
    setPreview(
      previewConfig(
        { rules: pRules.filter((r) => r.value.trim()), finalOutbound: pFinal, blockAds: pBlockAds },
        tokens.length,
      ),
    );
  };

  // ---------- tokens ----------

  const issueToken = async (userId: string) => {
    try {
      const r = await api.issueSubToken(userId);
      await navigator.clipboard.writeText(r.subUrl).catch(() => undefined);
      flash(`订阅链接已签发并复制：${r.subUrl}`);
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const rotateToken = async (t: SubTokenRow) => {
    const ok = await confirm({
      title: `重置订阅 token（${t.username ?? "该用户"}）`,
      message: "确认重置？旧订阅链接立即失效，客户端需重新导入。",
      confirmLabel: "重置",
      tone: "danger",
    });
    if (!ok) return;
    try {
      const r = await api.rotateSubToken(t.id);
      await navigator.clipboard.writeText(r.subUrl).catch(() => undefined);
      flash(`新链接已复制：${r.subUrl}`);
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const revokeToken = async (t: SubTokenRow) => {
    const ok = await confirm({
      title: `吊销订阅 token（${t.username ?? "该用户"}）`,
      message: "确认吊销？该用户的订阅链接立即失效。",
      confirmLabel: "吊销",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await api.revokeSubToken(t.id);
      flash("已吊销");
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const bindProfile = async (t: SubTokenRow, profileId: string | null) => {
    try {
      await api.setSubTokenProfile(t.id, profileId);
      flash(profileId ? "已切换分流档案，客户端下次更新订阅即生效" : "已回退默认档案");
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const copy = async (text: string, key: string) => {
    await navigator.clipboard.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied(""), 1500);
  };

  /** Append ?target=<format> unless "auto" (server sniffs the client UA). */
  const withTarget = (subUrl: string, target: SubFormat | "auto") =>
    target === "auto" ? subUrl : `${subUrl}${subUrl.includes("?") ? "&" : "?"}target=${target}`;

  const fetchQr = async (t: SubTokenRow, mode: "singbox" | "url"): Promise<string | null> => {
    // the QR endpoint decrypts the stored token; legacy hash-only rows
    // (created before encrypted storage) must be rotated once to recover
    const res = await fetch(`/api/subs/${t.id}/qr?mode=${mode}`);
    if (res.status === 404) {
      setError("token 不存在，请刷新页面");
      return null;
    }
    if (res.status === 409) {
      setError("该 token 创建于旧版本（未存明文），请点「重置」后即可恢复二维码与链接");
      return null;
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      setQrError(body?.error ?? `二维码生成失败（${res.status}）`);
      return null;
    }
    return URL.createObjectURL(await res.blob());
  };

  const showQr = async (t: SubTokenRow) => {
    const blobUrl = await fetchQr(t, "singbox");
    if (!blobUrl) return;
    setQrUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return blobUrl;
    });
    setQrMode("singbox");
    setQrTokenId(t.id);
  };

  const switchQrMode = async (t: SubTokenRow, mode: "singbox" | "url") => {
    if (mode === qrMode) return;
    const blobUrl = await fetchQr(t, mode);
    if (!blobUrl) return;
    setQrUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return blobUrl;
    });
    setQrMode(mode);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">订阅</h2>
        <div className="hidden text-sm text-zinc-500 sm:block">用户凭证、订阅 Token 与分流档案同页管理（原「用户」页已并入）</div>
      </div>

      {error && <div className="card text-sm text-red-400">{error}</div>}

      {/* ---------- users (HYPE-113: 原独立「用户」页迁入) ---------- */}
      <section id="users">
        <UsersSection />
      </section>

      {/* ---------- route profiles ---------- */}
      <div className="card space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-medium">分流档案</h3>
            <span className="text-xs text-zinc-500">
              订阅的路由规则模板；未绑定的订阅使用带「默认」标记的档案
            </span>
          </div>
          <button className="btn-primary" onClick={openNewProfile}>
            ＋ 新建分流档案
          </button>
        </div>
        {profiles.length === 0 ? (
          <EmptyState
            title="还没有分流档案"
            hint="分流档案决定订阅下发给客户端的分流规则（哪些直连、哪些走代理）。创建一个档案后，可在订阅 Token 上为它绑定使用。"
            action={{ label: "＋ 新建分流档案", onClick: openNewProfile }}
            bare
          />
        ) : (
          <div className="space-y-2">
            {profiles.map((p) => (
              <div key={p.id} className="rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-zinc-100">
                    {p.name} {p.isDefault && <span className="badge badge-gray ml-1" title="默认档案">默认</span>}
                    {p.builtin && <span className="badge badge-gray ml-1">内置</span>}
                  </span>
                  <span className="text-xs text-zinc-500">
                    {p.routeRules.length} 条规则 → {p.finalOutbound}
                    {p.options?.blockAds ? " · 广告拦截" : ""}
                  </span>
                  <span className="text-xs text-zinc-500">{p.tokenCount} 个订阅使用</span>
                  <div className="ml-auto flex gap-2">
                    {!p.isDefault && (
                      <button className="btn-ghost" onClick={() => makeDefault(p)}>
                        设为默认
                      </button>
                    )}
                    <button className="btn-ghost" onClick={() => openEditProfile(p)}>
                      编辑
                    </button>
                    {p.builtin && (
                      <button className="btn-ghost" onClick={resetBuiltin}>
                        恢复默认
                      </button>
                    )}
                    {!p.builtin && (
                      <button className="btn-danger" onClick={() => removeProfile(p)}>
                        删除
                      </button>
                    )}
                  </div>
                </div>
                {p.routeRules.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {p.routeRules.map((r, i) => (
                      <span key={i} className="badge badge-gray font-mono text-[11px]">
                        {r.match}:{r.value} → {r.outbound}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ---------- profile editor ---------- */}
      {showEditor && (
        <div className="card space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-medium">{editingId ? "编辑分流档案" : "新建分流档案"}</h3>
            <span className="text-xs text-zinc-500">预置模板：</span>
            {Object.entries(PRESETS).map(([key, preset]) => (
              <button key={key} className="btn-ghost !py-1 !text-xs" onClick={() => applyPreset(key)}>
                {preset.name}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label className="label">档案名称</label>
              <input className="input" value={pName} onChange={(e) => setPName(e.target.value)} />
            </div>
            <div>
              <label className="label">兜底出站（未命中任何规则时）</label>
              <select
                className="input"
                value={pFinal}
                onChange={(e) => setPFinal(e.target.value as SubProfile["finalOutbound"])}
              >
                <option value="PROXY">代理 PROXY</option>
                <option value="direct">直连 DIRECT</option>
                <option value="block">拦截 BLOCK</option>
              </select>
            </div>
            <div className="flex items-end">
              <label className="flex items-center gap-2 text-sm text-zinc-300">
                <input
                  type="checkbox"
                  checked={pBlockAds}
                  onChange={(e) => setPBlockAds(e.target.checked)}
                  className="size-4 accent-indigo-600"
                />
                广告拦截（geosite 广告域名 → BLOCK）
              </label>
            </div>
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between">
              <label className="label !mb-0">分流规则（从上到下匹配，命中即停）</label>
              <button className="btn-ghost !py-1 !text-xs" onClick={() => setPRules((p) => [...p, emptyRule()])}>
                ＋ 添加规则
              </button>
            </div>
            <div className="space-y-2">
              {pRules.length === 0 && (
                <div className="text-xs text-zinc-500">无规则 — 所有流量走兜底出站（私有 IP 仍直连）</div>
              )}
              {pRules.map((rule, i) => (
                <div key={i} className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800/60 p-2">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                    <span className="w-5 shrink-0 text-center text-xs text-zinc-500">{i + 1}</span>
                    <select
                      className="input !w-full sm:!w-36"
                      value={rule.match}
                      onChange={(e) =>
                        setPRules((prev) =>
                          prev.map((r, j) => (j === i ? { ...r, match: e.target.value as DraftRule["match"] } : r)),
                        )
                      }
                    >
                      {(Object.keys(MATCH_LABELS) as DraftRule["match"][]).map((m) => (
                        <option key={m} value={m}>
                          {MATCH_LABELS[m]}（{m}）
                        </option>
                      ))}
                    </select>
                    <input
                      className="input !w-full min-w-40 flex-1 sm:!w-64"
                      value={rule.value}
                      placeholder={rule.match === "ip_cidr" ? "10.0.0.0/8" : rule.match === "geosite" ? "cn" : ".cn"}
                      onChange={(e) =>
                        setPRules((prev) => prev.map((r, j) => (j === i ? { ...r, value: e.target.value } : r)))
                      }
                    />
                    <span className="hidden text-xs text-zinc-500 sm:inline">→</span>
                    <select
                      className="input !w-full sm:!w-36"
                      value={rule.outbound}
                      onChange={(e) =>
                        setPRules((prev) =>
                          prev.map((r, j) => (j === i ? { ...r, outbound: e.target.value as DraftRule["outbound"] } : r)),
                        )
                      }
                    >
                      {(Object.keys(OUTBOUND_LABELS) as DraftRule["outbound"][]).map((o) => (
                        <option key={o} value={o}>
                          {OUTBOUND_LABELS[o]}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex gap-1.5">
                    <button className="btn-ghost !px-2" title="上移" disabled={i === 0} onClick={() => moveRule(i, -1)}>
                      上移
                    </button>
                    <button
                      className="btn-ghost !px-2"
                      title="下移"
                      disabled={i === pRules.length - 1}
                      onClick={() => moveRule(i, 1)}
                    >
                      下移
                    </button>
                    <button
                      className="btn-danger !px-2"
                      title="删除规则"
                      onClick={() => setPRules((prev) => prev.filter((_, j) => j !== i))}
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {pError && <div className="text-sm text-red-400">{pError}</div>}

          {preview && (
            <pre className="max-h-64 overflow-auto rounded-lg bg-zinc-950 p-3 font-mono text-xs text-zinc-300">
              {preview}
            </pre>
          )}

          <div className="flex gap-2">
            <button className="btn-primary" onClick={saveProfile}>
              保存
            </button>
            <button className="btn-ghost" onClick={doPreview}>
              预览 sing-box 配置
            </button>
            <button className="btn-ghost" onClick={() => setShowEditor(false)}>
              取消
            </button>
          </div>
        </div>
      )}

      {/* ---------- tokens ---------- */}
      <div className="card space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="font-medium">订阅 Token</h3>
          <span className="text-xs text-zinc-500">每用户一个；切换档案后客户端下次更新订阅即生效</span>
        </div>
        {tokens.length === 0 ? (
          <div className="text-sm text-zinc-500">
            还没有订阅 token。在下方为用户签发一个，客户端导入后即可使用。
          </div>
        ) : (
          <div className="space-y-2">
            {tokens.map((t) => (
              <div key={t.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2">
                <span className="font-medium text-zinc-100">{t.username ?? "（用户已删除）"}</span>
                <span className="badge badge-gray font-mono">尾号 {t.tokenTail}</span>
                {t.hasLoopbackNodes && (
                  <span
                    className="badge badge-amber"
                    title="该用户名下有节点属于出口为 127.0.0.1 的实例，订阅里会包含无法连接的死节点；请在上方「用户」区块取消勾选这些入站，或在「服务器」页修改出口地址"
                  >
                    含 127.0.0.1 死节点
                  </span>
                )}
                <span className="text-xs text-zinc-500">
                  {t.accessCount} 次拉取{t.lastAccessAt ? ` · 最近 ${t.lastAccessAt.replace("T", " ").slice(0, 16)}` : ""}
                </span>
                <label className="flex flex-wrap items-center gap-1.5 text-xs text-zinc-400">
                  使用档案
                  <select
                    className="input !w-full sm:!w-40"
                    value={t.profileId ?? ""}
                    onChange={(e) => bindProfile(t, e.target.value || null)}
                  >
                    {profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                        {p.isDefault ? "（默认）" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="flex gap-2">
                  {t.subUrl && (
                    <label className="flex flex-wrap items-center gap-1 text-xs text-zinc-400">
                      复制
                      <select
                        className="input !w-full sm:!w-28"
                        value=""
                        onChange={(e) => {
                          const target = e.target.value as SubFormat;
                          if (!target) return;
                          copy(withTarget(t.subUrl!, target), `sub-${target}-${t.id}`);
                          // snap back to the placeholder so the same format
                          // can be copied again immediately
                          e.target.value = "";
                        }}
                      >
                        <option value="" disabled>
                          链接格式…
                        </option>
                        <option value="auto">自动（UA 识别）</option>
                        <option value="clash">Clash（YAML）</option>
                        <option value="singbox">sing-box（JSON）</option>
                        <option value="v2ray">v2ray（URI 列表）</option>
                      </select>
                    </label>
                  )}
                  <button className="btn-ghost" onClick={() => showQr(t)}>
                    二维码
                  </button>
                  <button className="btn-ghost" onClick={() => rotateToken(t)}>
                    重置
                  </button>
                  <button className="btn-danger" onClick={() => revokeToken(t)}>
                    吊销
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
        {users.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-t border-zinc-800 pt-3">
            <span className="text-xs text-zinc-500">为用户签发：</span>
            {users.map((u) => (
              <button key={u.id} className="btn-ghost !py-1 !text-xs" onClick={() => issueToken(u.id)}>
                ＠{u.username}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* ---------- QR modal ---------- */}
      {qrTokenId && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 max-sm:items-end"
          onClick={() => {
            setQrTokenId(null);
            setQrUrl("");
          }}
        >
          {/* HYPE-115 M3-3: bottom sheet on phones, centered modal from sm up. */}
          <div
            className="card space-y-3 text-center max-sm:w-full max-sm:rounded-b-none"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="font-medium">扫码导入订阅</div>
            {(() => {
              const t = tokens.find((x) => x.id === qrTokenId);
              if (!t) return null;
              return (
                <div className="flex justify-center gap-2">
                  <button
                    className={qrMode === "singbox" ? "btn-primary !py-1 !text-xs" : "btn-ghost !py-1 !text-xs"}
                    onClick={() => switchQrMode(t, "singbox")}
                  >
                    sing-box 导入
                  </button>
                  <button
                    className={qrMode === "url" ? "btn-primary !py-1 !text-xs" : "btn-ghost !py-1 !text-xs"}
                    onClick={() => switchQrMode(t, "url")}
                  >
                    通用订阅链接
                  </button>
                </div>
              );
            })()}
            {qrError ? (
              <div className="text-sm text-red-400">{qrError}</div>
            ) : (
              qrUrl && <img src={qrUrl} alt="订阅二维码" className="mx-auto size-64 rounded-lg bg-white p-2" />
            )}
            <div className="text-xs text-zinc-500">
              {qrMode === "singbox"
                ? "sing-box 官方客户端（SFI/SFM/SFA/Hiddify）选此模式：扫码后自动填入配置名与订阅链接"
                : "Shadowrocket / Stash / Clash Meta / v2rayNG 等选此模式：扫到的是订阅链接本身"}
            </div>
          </div>
        </div>
      )}

      {copied && <div className="fixed bottom-4 right-4 rounded bg-zinc-800 px-3 py-1.5 text-xs">已复制</div>}
    </div>
  );
}
