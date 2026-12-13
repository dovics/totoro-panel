import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { renderConfig, type RenderResult } from "./render";
import { singBoxBin } from "./binary";

/**
 * Official sing-box release binaries are built WITHOUT
 * `-tags with_v2ray_api`, so any config carrying experimental.v2ray_api
 * fails `sing-box download check` with:
 *   "v2ray api is not included in this build, rebuild with -tags with_v2ray_api"
 * The panel's own build (TOTORO_SINGBOX_BIN) typically includes the tag;
 * official releases (fresh installs on remote servers, CI) do not.
 *
 * renderV2rayAware() renders with the v2ray_api block first; when the
 * binary rejects exactly that block, it re-renders without it and attaches
 * a warning — user-level traffic stats degrade gracefully instead of the
 * whole apply/deploy pipeline failing.
 */

const NOT_INCLUDED_RE = /v2ray api is not included|not included in this build|with_v2ray_api/i;

export function isV2rayNotIncludedError(msg: string | undefined | null): boolean {
  return !!msg && NOT_INCLUDED_RE.test(msg);
}

/** Port for the v2ray_api listener (matches remote-deploy's V2RAY_API_PORT). */
export const V2RAY_API_PORT = 10085;

/** Warning attached to the render result when the binary lacks v2ray_api. */
export const V2RAY_DOWNGRADE_WARNING =
  "当前 sing-box 为官方发行版，不含 v2ray_api（-tags with_v2ray_api）；已自动省略该配置段。用户级流量统计不可用，其余功能不受影响。";

/**
 * Remove experimental.v2ray_api from a rendered config JSON (rollback path:
 * a forced config snapshot may carry the block even when the target binary
 * is an official release without the tag). Returns the input unchanged when
 * it is not JSON or has no such block.
 */
export function stripV2rayApi(json: string): string {
  try {
    const cfg = JSON.parse(json) as { experimental?: { v2ray_api?: unknown } };
    if (cfg && typeof cfg === "object" && cfg.experimental && typeof cfg.experimental === "object") {
      delete cfg.experimental.v2ray_api;
      return JSON.stringify(cfg, null, 2);
    }
  } catch {
    // not JSON — return unchanged; the retry check will surface the real error
  }
  return json;
}

/**
 * Render with v2ray_api; on "not included in this build" re-render without.
 * `render` mirrors renderForServer: (v2rayApiPort) => RenderResult.
 * This helper runs the real `sing-box check` probe once (cached per process).
 */
export async function renderV2rayAware(
  render: (v2rayApiPort: number | null) => RenderResult,
): Promise<RenderResult> {
  const withV2ray = render(V2RAY_API_PORT);
  const supported = await v2raySupported();
  if (supported) return withV2ray;
  const without = render(null);
  without.warnings.push(V2RAY_DOWNGRADE_WARNING);
  return without;
}

let cachedSupport: boolean | null = null;

/**
 * Whether the local binary accepts an experimental.v2ray_api block.
 * Probed with a minimal config via `sing-box check`, cached for the
 * process lifetime (a binary swap requires a panel restart anyway).
 */
export async function v2raySupported(): Promise<boolean> {
  if (cachedSupport !== null) return cachedSupport;
  const probe = renderConfig({
    server: {
      id: "probe",
      name: "probe",
      type: "local",
      publicHost: "127.0.0.1",
      host: null,
      port: null,
      username: null,
      authMode: "password" as const,
      secretEnc: null,
      secretFingerprint: null,
      notes: null,
      createdAt: "",
      updatedAt: "",
      lastTestAt: null,
      lastTestOk: null,
      lastTestMessage: null,
      logLevel: "info",
    },
    inbounds: [],
    users: [],
    userInbound: [],
    clashApiPort: 0,
    v2rayApiPort: V2RAY_API_PORT,
  });
  const dir = mkdtempSync(path.join(tmpdir(), "totoro-v2ray-"));
  const file = path.join(dir, "probe.json");
  try {
    writeFileSync(file, probe.json, "utf8");
    const proc = Bun.spawn([singBoxBin(), "check", "-c", file], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const code = await proc.exited;
    const msg = (err || out).trim();
    cachedSupport = code === 0;
    if (code !== 0 && !isV2rayNotIncludedError(msg)) {
      // Unexpected probe failure (binary broken?) — assume unsupported and
      // render without the block; the real pipeline check will surface any
      // remaining config errors.
      console.warn("[stats-mode] v2ray_api probe failed unexpectedly:", msg.slice(-200));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return cachedSupport;
}
