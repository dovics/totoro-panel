import { bootstrap, app, handleWsUpgrade, startLocalLiveMonitoring } from "./index";
import { resumeLocalEgress } from "./lib/local-egress-autostart";
import { addClient, removeClient, fanoutSnapshot } from "./lib/ws-hub";
import {
  addLogClient,
  removeLogClient,
  replayLog,
} from "./lib/loghub";
import { startCollector } from "./lib/logcollector";
bootstrap();
// live connections (HYPE-105): poll the local sing-box Clash API directly
// (loopback, no tunnel) so 本机代理 insights work without opening the page.
// Started with the server process, not at import time, so importing the app
// in tests does not spawn pollers against a real loopback Clash API.
startLocalLiveMonitoring();
// HYPE-112: bring the panel-local egress proxy back up after a panel
// restart (docker restart / host reboot). Persistence lives in the settings
// table, but the sing-box child process is gone the moment the panel exits —
// resume it here, after bootstrap, never crashing the panel on failure.
resumeLocalEgress().catch((e) => console.error("[autostart] resume failed", e));

type WsData = { serverId: string; kind?: "connections" | "logs" };
const wsData = (d: unknown) => (d ?? {}) as Partial<WsData>;
type WsClientHandle = { send: (data: string) => void; close: () => void };

const wsClientsBySocket = new Map<unknown, WsClientHandle>();

const port = Number(process.env.TOTORO_PORT ?? 5800);
Bun.serve({
  fetch(req, server) {
    // WebSocket upgrades for the live connections & log tail streams are
    // handled here, before Hono: Bun owns the WS lifecycle (open/message/close).
    const upgraded = handleWsUpgrade(req, server);
    if (upgraded) return upgraded;
    return app.fetch(req, server);
  },
  websocket: {
    open(ws) {
      const { serverId, kind } = wsData(ws.data);
      if (!serverId) return;
      const handle: WsClientHandle = {
        send: (data) => ws.send(data),
        close: () => ws.close(),
      };
      wsClientsBySocket.set(ws.data, handle);
      if (kind === "logs") {
        // make sure the collector is running for this server (idempotent),
        // subscribe, then paint from the ring buffer immediately
        startCollector(serverId);
        addLogClient(serverId, handle);
        replayLog(serverId, handle);
      } else {
        addClient(serverId, handle);
        // push the current snapshot immediately so the UI paints
        fanoutSnapshot(serverId);
      }
    },
    message() {
      /* client messages ignored (Clash pings are server-side) */
    },
    close(ws) {
      const handle = wsClientsBySocket.get(ws.data);
      const { serverId, kind } = wsData(ws.data);
      if (handle && serverId) {
        if (kind === "logs") removeLogClient(serverId, handle);
        else removeClient(serverId, handle);
      }
      wsClientsBySocket.delete(ws.data);
    },
  },
  port,
  // remote install/deploy pipelines run many SSH steps; give them room
  idleTimeout: 255,
});
console.log(`[totoro-panel] listening on http://127.0.0.1:${port}`);
