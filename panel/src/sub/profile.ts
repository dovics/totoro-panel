import { z } from "zod";

/**
 * Route profiles for subscription rendering (HYPE-95).
 *
 * A profile is an ordered list of rules + a final outbound. Both the
 * sing-box and Clash renderers translate the same abstract rules into
 * their native syntax, so the panel stores one canonical form:
 *
 *   { match, value, outbound }
 *
 * `match` is the abstract matcher; renderers map it per format
 * (sing-box: domain_suffix/ip_cidr/... ; Clash: DOMAIN-SUFFIX/IP-CIDR/...).
 * `geosite`/`geoip` only accept the built-in list references (e.g. "cn",
 * "ads") — custom .srs uploads are out of scope by design.
 */

export const RULE_MATCHES = [
  "domain_suffix",
  "domain",
  "domain_keyword",
  "ip_cidr",
  "geosite",
  "geoip",
] as const;

export const RULE_OUTBOUNDS = ["PROXY", "direct", "block"] as const;

export type RuleMatch = (typeof RULE_MATCHES)[number];
export type RuleOutbound = (typeof RULE_OUTBOUNDS)[number];

export type SubRouteRule = {
  match: RuleMatch;
  value: string;
  outbound: RuleOutbound;
};

export type SubProfileOptions = {
  /** DEPRECATED / unused by renderers since rules carry geosite explicitly. */
  geositeCnDirect?: boolean;
  /** Inject the ad-block rule set → block outbound. */
  blockAds?: boolean;
  /** Keep the clash_api experimental block in rendered sing-box configs. */
  clashApi?: boolean;
};

export const routeRuleSchema = z.object({
  match: z.enum(RULE_MATCHES),
  value: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\s]+$/, "规则值不能包含空白字符"),
  outbound: z.enum(RULE_OUTBOUNDS),
});

export const profileOptionsSchema = z.object({
  geositeCnDirect: z.boolean().optional().default(true),
  blockAds: z.boolean().optional().default(false),
  clashApi: z.boolean().optional().default(true),
});

export const profileUpsertSchema = z.object({
  name: z.string().min(1).max(64),
  routeRules: z.array(routeRuleSchema).max(200),
  finalOutbound: z.enum(RULE_OUTBOUNDS).default("PROXY"),
  options: profileOptionsSchema.default({
    geositeCnDirect: true,
    blockAds: false,
    clashApi: true,
  }),
  isDefault: z.boolean().optional(),
});

export type ProfileUpsert = z.infer<typeof profileUpsertSchema>;

/** Validate a CIDR / IP literal for ip_cidr rules (loose sanity check). */
const CIDR_RE = /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$|^[0-9a-fA-F:]+\/\d{1,3}$/;

/** Structural validation beyond the zod shape — returns an error message or null. */
export function validateRule(rule: SubRouteRule): string | null {
  switch (rule.match) {
    case "domain_suffix":
      if (!rule.value.startsWith(".") && !rule.value.includes(".")) {
        return `domain_suffix 期望形如 ".cn" 或 "example.com"，收到 "${rule.value}"`;
      }
      break;
    case "domain_keyword":
      if (rule.value.length > 64) return "domain_keyword 关键字过长";
      break;
    case "ip_cidr":
      if (!CIDR_RE.test(rule.value)) return `ip_cidr 期望 CIDR 格式，收到 "${rule.value}"`;
      break;
    case "geosite":
    case "geoip":
      if (!/^[a-z0-9-]{1,32}$/i.test(rule.value)) {
        return `geosite/geoip 仅支持内置列表名（如 cn / ads / private），收到 "${rule.value}"`;
      }
      break;
    case "domain":
      if (/\s/.test(rule.value)) return "domain 值不能包含空白";
      break;
  }
  return null;
}

// ---------- built-in profile & presets -------------------------------------

/**
 * The default rule list — exactly what the pre-HYPE-95 hard-coded template
 * produced (private IP direct + geosite-cn direct + final PROXY). The
 * built-in default profile carries this list; the renderer appends the
 * ip_is_private rule itself as the always-first fallback.
 */
export const DEFAULT_ROUTE_RULES: SubRouteRule[] = [
  { match: "geosite", value: "cn", outbound: "direct" },
];

export const DEFAULT_PROFILE_OPTIONS: Required<SubProfileOptions> = {
  geositeCnDirect: true,
  blockAds: false,
  clashApi: true,
};

/** One-click templates offered in the management UI. */
export type ProfileTemplate = {
  key: string;
  label: string;
  description: string;
  finalOutbound: RuleOutbound;
  options: SubProfileOptions;
  rules: SubRouteRule[];
};

export const PROFILE_TEMPLATES: ProfileTemplate[] = [
  {
    key: "cn-direct",
    label: "国内直连 + 全局代理",
    description: "国内域名与私有 IP 直连，其余走代理（历史默认行为）",
    finalOutbound: "PROXY",
    options: { geositeCnDirect: true, blockAds: false, clashApi: true },
    rules: [{ match: "geosite", value: "cn", outbound: "direct" }],
  },
  {
    key: "global",
    label: "全局代理",
    description: "仅私有 IP 直连，其余全部走代理",
    finalOutbound: "PROXY",
    options: { geositeCnDirect: false, blockAds: false, clashApi: true },
    rules: [],
  },
  {
    key: "cn-direct-adblock",
    label: "绕过大陆 + 广告拦截",
    description: "广告域名拦截（geosite-ads），国内直连，其余走代理",
    finalOutbound: "PROXY",
    options: { geositeCnDirect: true, blockAds: true, clashApi: true },
    rules: [{ match: "geosite", value: "cn", outbound: "direct" }],
  },
];

export function templateByKey(key: string): ProfileTemplate | undefined {
  return PROFILE_TEMPLATES.find((t) => t.key === key);
}

// ---------- rendering helpers -------------------------------------------------

/** sing-box matcher keyword for an abstract rule match. */
export function singboxMatchOf(match: RuleMatch): string {
  return match; // same vocabulary as sing-box route rules
}

/** Clash Meta rule head for an abstract rule match. */
export function clashMatchOf(match: RuleMatch): string {
  switch (match) {
    case "domain_suffix":
      return "DOMAIN-SUFFIX";
    case "domain":
      return "DOMAIN";
    case "domain_keyword":
      return "DOMAIN-KEYWORD";
    case "ip_cidr":
      return "IP-CIDR";
    case "geosite":
      return "GEOSITE";
    case "geoip":
      return "GEOIP";
  }
}

/**
 * The profile shape renderers consume — always fully resolved (no nulls).
 * `rules` is the ordered user list; the built-in private-IP rule is added
 * by the renderers themselves.
 */
export type ResolvedProfile = {
  id: string;
  name: string;
  rules: SubRouteRule[];
  finalOutbound: RuleOutbound;
  options: Required<SubProfileOptions>;
  /** Warnings collected while resolving (e.g. invalid stored rules skipped). */
  warnings: string[];
};

/** Parse a stored profile row (or null) into a ResolvedProfile. */
export function resolveProfile(
  row:
    | {
        id: string;
        name: string;
        routeRules: unknown;
        finalOutbound: string;
        options: unknown;
      }
    | null
    | undefined,
): ResolvedProfile {
  const warnings: string[] = [];
  if (!row) {
    return {
      id: "builtin-default",
      name: "内置默认",
      rules: DEFAULT_ROUTE_RULES,
      finalOutbound: "PROXY",
      options: { ...DEFAULT_PROFILE_OPTIONS },
      warnings,
    };
  }
  let rules: SubRouteRule[] = [];
  const raw = row.routeRules;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const parsed = routeRuleSchema.safeParse(item);
      if (!parsed.success) {
        warnings.push(`忽略非法分流规则: ${JSON.stringify(item)}`);
        continue;
      }
      rules.push(parsed.data);
    }
  } else {
    warnings.push("分流规则数据损坏，已回退内置默认规则");
    rules = DEFAULT_ROUTE_RULES;
  }
  const optionsParsed = profileOptionsSchema.safeParse(row.options ?? {});
  const options: Required<SubProfileOptions> = optionsParsed.success
    ? { ...DEFAULT_PROFILE_OPTIONS, ...optionsParsed.data }
    : { ...DEFAULT_PROFILE_OPTIONS };
  const finalOutbound = (RULE_OUTBOUNDS as readonly string[]).includes(row.finalOutbound)
    ? (row.finalOutbound as RuleOutbound)
    : "PROXY";
  return { id: row.id, name: row.name, rules, finalOutbound, options, warnings };
}

/**
 * Build the effective rule list for a subscription render: the token's
 * bound profile, falling back to the panel default profile, finally to
 * the built-in template when no profile rows exist yet.
 */
export function effectiveRulesForProfile(profile: ResolvedProfile): {
  rules: SubRouteRule[];
  final: RuleOutbound;
  blockAds: boolean;
  warnings: string[];
} {
  const blockAds = profile.options.blockAds === true;
  const rules = [...profile.rules];
  if (blockAds) {
    // ad-block runs before user rules so ads never leak through a later
    // catch-all; direct rules below cannot unblock a blocked domain.
    rules.unshift({ match: "geosite", value: "category-ads-all", outbound: "block" });
  }
  return { rules, final: profile.finalOutbound, blockAds, warnings: profile.warnings };
}
