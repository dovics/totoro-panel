/**
 * One-shot live verification of the server bootstrap wizard (HYPE-94).
 *
 * Registers (or reuses) the `vultr-sg` SSH server in the dev database and
 * drives it through the full wizard: default inbounds + default user +
 * install + remote deploy. Idempotent — safe to re-run; an already
 * bootstrapped server reports `alreadyBootstrapped` and keeps every
 * credential untouched.
 *
 * Dev-only, not part of the test suite. Run from the repo root with the
 * real master key in .env:
 *
 *   TOTORO_DATA_DIR=./.tmp-wizard-live bun scripts/bootstrap-live.ts
 *
 * The SSH target must be reachable with the credentials configured on the
 * server row (host alias via ~/.ssh/config, or stored password/key).
 */
import { bootstrap } from "../panel/src/index";
import { getDb } from "../panel/src/db";
import { servers } from "../panel/src/db/schema";
import { bootstrapServer } from "../panel/src/singbox/bootstrap";
import { eq } from "drizzle-orm";

bootstrap();

const db = getDb();
const HOST = process.argv[2] ?? "45.32.113.130";

async function main() {
  // register (or reuse) the server row
  let [row] = db.select().from(servers).where(eq(servers.host, HOST)).all();
  if (!row) {
    const { newId } = await import("../panel/src/lib/auth");
    const inserted = await db
      .insert(servers)
      .values({
        id: newId(),
        name: "vultr-sg",
        type: "ssh",
        host: HOST,
        port: 22,
        username: "root",
        authMode: "ssh-config",
        publicHost: HOST,
        notes: "Singapore exit (bootstrap wizard live verification)",
      })
      .returning();
    row = inserted[0];
    console.log("registered server", row.id);
  } else {
    console.log("reusing server", row.id, `(authMode=${row.authMode})`);
  }

  const result = await bootstrapServer(row.id, {
    protocols: ["vless", "hysteria2"],
    vlessPort: 443,
    hy2Port: 36712,
    adminUsername: "admin",
    deployAfter: true,
  });

  console.log("\n=== bootstrap result ===");
  console.log("ok:", result.ok, "alreadyBootstrapped:", result.alreadyBootstrapped);
  for (const s of result.steps) {
    console.log(` ${s.ok ? "✓" : "✗"} ${s.step}: ${s.detail}`);
    for (const o of s.outputs ?? []) {
      console.log(`    $ ${o.name} (code ${o.code})`);
    }
  }
  console.log("revision:", result.revision, "username:", result.username);
  if (!result.ok) {
    console.log("error:", result.error);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error("fatal:", e);
  process.exit(1);
});
