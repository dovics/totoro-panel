import { describe, test, expect } from "bun:test";
import { isV2rayNotIncludedError, stripV2rayApi, V2RAY_DOWNGRADE_WARNING } from "../src/singbox/stats-mode";

describe("stats-mode helpers", () => {
  test("isV2rayNotIncludedError matches the official-build FATAL message (with ANSI)", () => {
    const err = "\u001B[31mFATAL\u001B[0m[0000] create v2ray-server: v2ray api is not included in this build, rebuild with -tags with_v2ray_api";
    expect(isV2rayNotIncludedError(err)).toBe(true);
  });

  test("isV2rayNotIncludedError rejects unrelated check errors", () => {
    expect(isV2rayNotIncludedError("FATAL[0000] decode config: unknown field foo")).toBe(false);
    expect(isV2rayNotIncludedError("")).toBe(false);
    expect(isV2rayNotIncludedError(undefined)).toBe(false);
    expect(isV2rayNotIncludedError("listen tcp 127.0.0.1:443: bind: address already in use")).toBe(false);
  });

  test("stripV2rayApi removes only the v2ray_api block, keeps clash_api", () => {
    const input = JSON.stringify({
      log: { level: "info" },
      experimental: {
        clash_api: { external_controller: "127.0.0.1:9090" },
        v2ray_api: { listen: "127.0.0.1:10085", stats: { enabled: true } },
      },
      inbounds: [],
      outbounds: [{ type: "direct", tag: "direct" }],
    });
    const out = JSON.parse(stripV2rayApi(input)) as {
      experimental: Record<string, unknown>;
    };
    expect(out.experimental.clash_api).toBeDefined();
    expect(out.experimental.v2ray_api).toBeUndefined();
    expect(out.inbounds).toEqual([]);
  });

  test("stripV2rayApi passes through non-JSON and configs without the block", () => {
    expect(stripV2rayApi("not json at all")).toBe("not json at all");
    const noBlock = { experimental: { clash_api: { external_controller: "x" } } };
    const out = JSON.parse(stripV2rayApi(JSON.stringify(noBlock))) as typeof noBlock;
    expect(out).toEqual(noBlock);
  });

  test("downgrade warning is a non-empty localized string", () => {
    expect(V2RAY_DOWNGRADE_WARNING.length).toBeGreaterThan(10);
    expect(V2RAY_DOWNGRADE_WARNING).toContain("v2ray_api");
  });
});
