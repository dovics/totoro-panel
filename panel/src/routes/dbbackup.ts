import { Hono } from "hono";
import { getDb } from "../db";
import { actorFrom, recordAudit } from "../lib/audit";
import {
  backupStatus,
  runBackupNow,
  backupDir,
} from "../lib/backups";

/**
 * SQLite snapshot backup routes (stage 9, HYPE-90):
 *   GET    /api/backup/db           — status (schedule + last result) + file list
 *   POST   /api/backup/db/run       — run one backup now
 *   GET    /api/backup/db/:file     — download a snapshot file
 *   DELETE /api/backup/db/:file     — delete a snapshot file
 *
 * The JSON config export/import (config secrets included) lives in
 * routes/safety.ts; these routes cover the raw SQLite database snapshots.
 */

const FILE_RE = /^panel-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db$/;

export function dbBackupRoutes() {
  const routes = new Hono();

  routes.get("/backup/db", (c) => {
    const fs = require("node:fs");
    const status = backupStatus();
    let files: Array<{ file: string; bytes: number; mtime: string }> = [];
    try {
      files = fs
        .readdirSync(backupDir())
        .filter((f: string) => FILE_RE.test(f))
        .map((f: string) => {
          const st = fs.statSync(`${backupDir()}/${f}`);
          return { file: f, bytes: st.size, mtime: st.mtime.toISOString() };
        })
        .sort((a: { file: string }, b: { file: string }) => (a.file < b.file ? 1 : -1));
    } catch {
      /* dir may not exist yet */
    }
    return c.json({ ...status, files });
  });

  routes.post("/backup/db/run", (c) => {
    const result = runBackupNow();
    recordAudit({
      actor: actorFrom(c),
      action: "backup.db",
      target: "backup:sqlite",
      detail: result.ok
        ? `SQLite 快照完成：${result.file} (${Math.round((result.bytes ?? 0) / 1024)} KB)`
        : `SQLite 快照失败：${result.error}`,
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return c.json(result, result.ok ? 200 : 500);
  });

  routes.get("/backup/db/:file", (c) => {
    const file = c.req.param("file");
    if (!FILE_RE.test(file)) return c.json({ error: "无效的备份文件名" }, 400);
    const path = `${backupDir()}/${file}`;
    const fs = require("node:fs");
    if (!fs.existsSync(path)) return c.json({ error: "备份文件不存在" }, 404);
    recordAudit({
      actor: actorFrom(c),
      action: "backup.db.download",
      target: `backup:${file}`,
      detail: "下载 SQLite 快照",
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return new Response(Bun.file(path), {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="${file}"`,
      },
    });
  });

  routes.delete("/backup/db/:file", (c) => {
    const file = c.req.param("file");
    if (!FILE_RE.test(file)) return c.json({ error: "无效的备份文件名" }, 400);
    const path = `${backupDir()}/${file}`;
    const fs = require("node:fs");
    if (!fs.existsSync(path)) return c.json({ error: "备份文件不存在" }, 404);
    fs.unlinkSync(path);
    recordAudit({
      actor: actorFrom(c),
      action: "backup.db.delete",
      target: `backup:${file}`,
      detail: "删除 SQLite 快照",
      ip: c.req.header("x-forwarded-for") ?? null,
    });
    return c.json({ ok: true });
  });

  return routes;
}
