import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { zValidator } from "@hono/zod-validator";
import { getDb } from "../db";
import { subProfiles, subTokens } from "../db/schema";
import { newId } from "../lib/auth";
import { actorFrom, recordAudit } from "../lib/audit";
import { ipOf } from "./route-helpers";
import { resolveProfile } from "../sub/profile";
import {
  profileUpsertSchema,
  validateRule,
  DEFAULT_ROUTE_RULES,
  DEFAULT_PROFILE_OPTIONS,
} from "../sub/profile";

/**
 * Route profile CRUD (HYPE-95).
 *
 *   GET    /api/sub-profiles            list all profiles
 *   GET    /api/sub-profiles/:id        one profile (+ which tokens use it)
 *   POST   /api/sub-profiles            create
 *   PATCH  /api/sub-profiles/:id        update (name/rules/final/options)
 *   DELETE /api/sub-profiles/:id        delete (builtin + default protected)
 *   POST   /api/sub-profiles/:id/reset  restore the built-in default rules
 *
 * Exactly one profile is the global default (is_default=1). The built-in
 * default row (id=profile-default) can be edited ("恢复默认") but never
 * deleted, so every token always resolves to a usable profile.
 */

const BUILTIN_DEFAULT_ID = "profile-default";

function ruleErrors(rules: Array<{ match: string; value: string; outbound: string }>): string[] {
  const errors: string[] = [];
  for (const [i, r] of rules.entries()) {
    const msg = validateRule(r as never);
    if (msg) errors.push(`第 ${i + 1} 条规则：${msg}`);
  }
  return errors;
}

/** Keep the "exactly one default profile" invariant. */
function makeOnlyDefault(db: ReturnType<typeof getDb>, id: string) {
  db.update(subProfiles).set({ isDefault: false }).run();
  db.update(subProfiles).set({ isDefault: true }).where(eq(subProfiles.id, id)).run();
}

export function subProfileRoutes() {
  const routes = new Hono();

  routes.get("/", (c) => {
    const db = getDb();
    const rows = db.select().from(subProfiles).orderBy(subProfiles.createdAt).all();
    const usage = db.select({ profileId: subTokens.profileId }).from(subTokens).all();
    const counts = new Map<string, number>();
    for (const u of usage) {
      if (!u.profileId) continue;
      counts.set(u.profileId, (counts.get(u.profileId) ?? 0) + 1);
    }
    return c.json({
      profiles: rows.map((p) => ({
        ...p,
        tokenCount: counts.get(p.id) ?? 0,
        builtin: !!p.builtin,
        isDefault: !!p.isDefault,
      })),
      templates: [
        { key: "cn-direct", label: "国内直连 + 全局代理" },
        { key: "global", label: "全局代理" },
        { key: "cn-direct-adblock", label: "绕过大陆 + 广告拦截" },
      ],
    });
  });

  routes.get("/:id", (c) => {
    const db = getDb();
    const [row] = db.select().from(subProfiles).where(eq(subProfiles.id, c.req.param("id"))).all();
    if (!row) return c.json({ error: "分流档案不存在" }, 404);
    return c.json({ profile: row });
  });

  routes.post("/", zValidator("json", profileUpsertSchema), (c) => {
    const db = getDb();
    const body = c.req.valid("json");
    const errors = ruleErrors(body.routeRules);
    if (errors.length) return c.json({ error: errors.join("；") }, 400);
    const id = newId();
    db.insert(subProfiles)
      .values({
        id,
        name: body.name,
        isDefault: false,
        routeRules: body.routeRules,
        finalOutbound: body.finalOutbound,
        options: body.options,
      })
      .run();
    if (body.isDefault) makeOnlyDefault(db, id);
    recordAudit({
      actor: actorFrom(c),
      action: "sub-profile.create",
      target: `sub-profile:${id}`,
      detail: `创建分流档案「${body.name}」（${body.routeRules.length} 条规则，final=${body.finalOutbound}）`,
      ip: ipOf(c),
    });
    const [row] = db.select().from(subProfiles).where(eq(subProfiles.id, id)).all();
    return c.json({ profile: row }, 201);
  });

  routes.patch("/:id", zValidator("json", profileUpsertSchema.partial()), (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const [row] = db.select().from(subProfiles).where(eq(subProfiles.id, id)).all();
    if (!row) return c.json({ error: "分流档案不存在" }, 404);
    const body = c.req.valid("json");
    if (body.routeRules) {
      const errors = ruleErrors(body.routeRules);
      if (errors.length) return c.json({ error: errors.join("；") }, 400);
    }
    db.update(subProfiles)
      .set({
        name: body.name ?? row.name,
        routeRules: body.routeRules ?? row.routeRules,
        finalOutbound: body.finalOutbound ?? row.finalOutbound,
        options: body.options ?? row.options,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(subProfiles.id, id))
      .run();
    if (body.isDefault) makeOnlyDefault(db, id);
    const ruleCount = body.routeRules?.length ?? (row.routeRules as unknown[] | null)?.length ?? 0;
    recordAudit({
      actor: actorFrom(c),
      action: "sub-profile.update",
      target: `sub-profile:${id}`,
      detail: `更新分流档案「${body.name ?? row.name}」（${ruleCount} 条规则，final=${body.finalOutbound ?? row.finalOutbound}${body.isDefault ? "，设为默认" : ""}）`,
      ip: ipOf(c),
    });
    const [updated] = db.select().from(subProfiles).where(eq(subProfiles.id, id)).all();
    return c.json({ profile: updated });
  });

  routes.delete("/:id", (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const [row] = db.select().from(subProfiles).where(eq(subProfiles.id, id)).all();
    if (!row) return c.json({ error: "分流档案不存在" }, 404);
    if (row.builtin) return c.json({ error: "内置默认档案不可删除（可编辑恢复默认规则）" }, 400);
    if (row.isDefault) return c.json({ error: "默认档案不可删除，请先将其他档案设为默认" }, 400);
    db.delete(subProfiles).where(eq(subProfiles.id, id)).run();
    // tokens bound to the deleted profile fall back to the default (NULL them
    // out so the UI shows the resolved state instead of a dangling binding)
    db.update(subTokens).set({ profileId: null }).where(eq(subTokens.profileId, id)).run();
    recordAudit({
      actor: actorFrom(c),
      action: "sub-profile.delete",
      target: `sub-profile:${id}`,
      detail: `删除分流档案「${row.name}」，已绑定订阅回退默认档案`,
      ip: ipOf(c),
    });
    return c.json({ ok: true });
  });

  // POST /:id/reset — restore the built-in default rule set (editable default)
  routes.post("/:id/reset", (c) => {
    const db = getDb();
    const id = c.req.param("id");
    const [row] = db.select().from(subProfiles).where(eq(subProfiles.id, id)).all();
    if (!row) return c.json({ error: "分流档案不存在" }, 404);
    if (!row.builtin) return c.json({ error: "仅内置默认档案支持一键恢复" }, 400);
    db.update(subProfiles)
      .set({
        name: "默认（国内直连）",
        routeRules: DEFAULT_ROUTE_RULES,
        finalOutbound: "PROXY",
        options: DEFAULT_PROFILE_OPTIONS,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(subProfiles.id, id))
      .run();
    recordAudit({
      actor: actorFrom(c),
      action: "sub-profile.reset",
      target: `sub-profile:${id}`,
      detail: "内置默认档案已恢复出厂规则",
      ip: ipOf(c),
    });
    const [updated] = db.select().from(subProfiles).where(eq(subProfiles.id, id)).all();
    return c.json({ profile: updated });
  });

  return routes;
}

export { BUILTIN_DEFAULT_ID };
