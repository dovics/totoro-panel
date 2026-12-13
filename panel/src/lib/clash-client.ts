/**
 * Minimal Clash API client routed through the SSH tunnel's loopback
 * listener (stage 5, HYPE-86). Plain HTTP/1.1 — GET for reads, DELETE for
 * connection kills. No extra dependencies.
 *
 * The WS stream (/connections, /traffic) is consumed by the poller as
 * plain JSON GETs: the REST body is identical to the WS frames and a
 * 1s poll cadence matches the UI needs, while being trivially restartable
 * after tunnel reconnects.
 */
import { tunnelSocket } from "./tunnel";
import type { ClashConnectionsReply } from "./live";

export class ClashApiError extends Error {}

/** Perform one HTTP request through the server's tunnel, parse JSON. */
export function clashGet<T>(serverId: string, path: string, timeoutMs = 8_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    tunnelSocket(serverId, (sock, err) => {
      if (err || !sock) {
        reject(new ClashApiError(`Clash API 不可达：${err?.message ?? "隧道未连接"}`));
        return;
      }
      const req = [
        `GET ${path} HTTP/1.1`,
        "Host: 127.0.0.1",
        "Accept: application/json",
        "Connection: close",
        "\r\n",
      ].join("\r\n");
      let buf = Buffer.alloc(0);
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { sock.destroy(); } catch { /* ignore */ }
        fn();
      };
      const timer = setTimeout(() => {
        finish(() => reject(new ClashApiError("Clash API 响应超时")));
      }, timeoutMs);

      sock.on("data", (chunk: Buffer) => {
        if (done) return;
        buf = Buffer.concat([buf, chunk]);
        const headerEnd = buf.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerText = buf.subarray(0, headerEnd).toString();
        // 1xx interim responses are skipped by continuing to accumulate
        if (/^HTTP\/1\.[01] 1\d\d/.test(headerText)) {
          buf = buf.subarray(headerEnd + 4);
          return;
        }
        const cm = /content-length:\s*(\d+)/i.exec(headerText);
        const bodyStart = headerEnd + 4;
        if (cm) {
          const declared = Number(cm[1]);
          if (buf.length - bodyStart < declared) return; // wait for full body
        }
        const body = buf.subarray(bodyStart).toString("utf8");
        finish(() => {
          try {
            resolve(JSON.parse(body) as T);
          } catch (e) {
            reject(new ClashApiError(`Clash API 响应解析失败：${(e as Error).message}`));
          }
        });
      });
      sock.on("error", (e) => {
        finish(() => reject(new ClashApiError(`Clash API 连接错误：${e.message}`)));
      });
      sock.write(req);
    });
  });
}

/** Fetch the full active-connections snapshot; null when unreachable. */
export async function fetchConnections(serverId: string): Promise<ClashConnectionsReply | null> {
  try {
    return await clashGet<ClashConnectionsReply>(serverId, "/connections");
  } catch {
    return null;
  }
}

/**
 * Kill one connection: DELETE /connections/:id through the tunnel.
 * 404 counts as success (already closed).
 */
export async function closeConnection(serverId: string, connId: string): Promise<void> {
  const res = await clashRequest(serverId, "DELETE", `/connections/${encodeURIComponent(connId)}`);
  if (res.status !== 204 && res.status !== 200 && res.status !== 404) {
    throw new ClashApiError(`断开连接失败：HTTP ${res.status} ${res.body.slice(0, 200)}`);
  }
}

/** Raw HTTP request through the tunnel (non-GET verbs). */
export function clashRequest(
  serverId: string,
  method: string,
  path: string,
  timeoutMs = 8_000,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    tunnelSocket(serverId, (sock, err) => {
      if (err || !sock) {
        reject(new ClashApiError(`Clash API 不可达：${err?.message ?? "隧道未连接"}`));
        return;
      }
      const req = [
        `${method} ${path} HTTP/1.1`,
        "Host: 127.0.0.1",
        `Content-Length: 0`,
        "Connection: close",
        "\r\n",
      ].join("\r\n");
      let buf = Buffer.alloc(0);
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        sock.destroy();
        reject(new ClashApiError("Clash API 响应超时"));
      }, timeoutMs);
      sock.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
      });
      const settle = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const headerEnd = buf.indexOf("\r\n\r\n");
        const headerText = headerEnd === -1 ? buf.toString() : buf.subarray(0, headerEnd).toString();
        const status = Number(/^HTTP\/1\.[01] (\d+)/.exec(headerText)?.[1] ?? 0);
        const body = headerEnd === -1 ? "" : buf.subarray(headerEnd + 4).toString("utf8");
        sock.destroy();
        if (!status) {
          reject(new ClashApiError("Clash API 响应无效"));
        } else {
          resolve({ status, body });
        }
      };
      // responses finish with the connection close (Connection: close)
      sock.on("close", () => settle());
      sock.on("error", (e) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          sock.destroy();
          reject(new ClashApiError(`Clash API 连接错误：${e.message}`));
        }
      });
      sock.write(req);
    });
  });
}
