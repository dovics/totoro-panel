/**
 * Minimal Clash /logs stream client (stage 7, HYPE-88).
 *
 * The log collector (lib/logcollector.ts) opens GET /logs through the
 * same SSH tunnel used by the connections poller — this module owns the
 * payload parsing and re-exports the tunnel socket accessor, keeping
 * clash-client.ts free of stream semantics.
 */
import { tunnelSocket } from "./tunnel";
import type { LogEntry } from "./logstore";

export { tunnelSocket };

/** Parse one Clash API /logs stream line: {"type":"info","payload":"..."}. */
export function parseClashLog(line: string): LogEntry | null {
  const text = line.trim();
  if (!text) return null;
  try {
    const obj = JSON.parse(text) as { type?: string; payload?: string };
    if (typeof obj.payload === "string") {
      return {
        ts: new Date().toISOString(),
        level: (obj.type ?? "info").toLowerCase(),
        proxy: "clash",
        payload: obj.payload,
      };
    }
    return null;
  } catch {
    // non-JSON lines still matter (sing-box startup banners etc.)
    return { ts: new Date().toISOString(), level: "info", proxy: "clash", payload: text };
  }
}
