/**
 * SSH local port forwarding manager (stage 5, HYPE-86).
 *
 * The Clash /traffic + /connections WebSocket APIs bind to 127.0.0.1 on each
 * remote server. The panel implements SSH -L style forwarding itself:
 *
 *   panel net.Server (127.0.0.1:<localPort>)
 *     -> per-connection ssh2 forwardOut channel
 *       -> server 127.0.0.1:9090
 *
 * One forwarding connection per server, kept open with auto-reconnect and
 * exponential backoff (1s .. 60s). Consumers open plain HTTP/WS connections
 * to 127.0.0.1:<localPort> and the bytes are piped through the SSH channel.
 *
 * No secrets are stored: the tunnel borrows the operator's own OpenSSH
 * setup (aliases from ~/.ssh/config, agent / identity files) exactly like
 * the exec layer in lib/remote.ts.
 */
import { Client, type ConnectConfig } from "ssh2";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { parseSshConfig } from "./remote";
import { getDb } from "../db";
import { servers } from "../db/schema";
import { eq } from "drizzle-orm";

export type TunnelTarget = {
  serverId: string;
  host: string;
  port: number;
  username: string;
};

export type TunnelState = {
  serverId: string;
  /** 127.0.0.1:<localPort> while the listener exists, null otherwise. */
  localPort: number | null;
  status: "connected" | "connecting" | "reconnecting" | "error";
  /** RFC 3339 timestamp of the last successful SSH connect. */
  lastConnectedAt: string | null;
  lastError: string | null;
};

type TunnelInternal = {
  state: TunnelState;
  target: TunnelTarget;
  /** Loopback listener; stays bound across SSH reconnects for a stable port. */
  listener: net.Server | null;
  client: Client | null;
  /** Set while connect() is in flight; prevents duplicate attempts. */
  connecting: boolean;
  /** Set by stop() so pending reconnects do not resurrect the tunnel. */
  stopped: boolean;
  /** Backoff counter (attempt number for the current outage). */
  attempts: number;
  timer: ReturnType<typeof setTimeout> | null;
};

const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const CONNECT_TIMEOUT_MS = 12_000;

/** serverId -> tunnel. One forwarding connection per server. */
const tunnels = new Map<string, TunnelInternal>();

function resolveConnectOpts(target: TunnelTarget): ConnectConfig {
  const opts: ConnectConfig = {
    host: target.host,
    port: target.port,
    username: target.username,
    readyTimeout: CONNECT_TIMEOUT_MS,
    tryKeyboard: false,
  };
  try {
    const cfgPath = path.join(os.homedir(), ".ssh", "config");
    const cfg = parseSshConfig(readFileSync(cfgPath, "utf8"));
    // Exact alias match first; when the stored server host is a raw IP that
    // only appears as a HostName inside an alias entry, fall back to that
    // entry — its IdentityFile is how the operator actually authenticates.
    let entry = cfg.get(target.host);
    if (!entry) {
      for (const e of cfg.values()) {
        if (e.hostName && e.hostName === target.host && e.identityFiles.length) {
          entry = e;
          break;
        }
      }
    }
    if (entry) {
      opts.host = entry.hostName ?? target.host;
      opts.port = target.port !== 22 ? target.port : (entry.port ?? target.port);
      opts.username = target.username || entry.user || "root";
      if (entry.identityFiles.length) {
        opts.privateKey = readFileSync(entry.identityFiles[0]!, "utf8");
      }
    }
  } catch {
    // no readable ~/.ssh/config — connect with the raw values
  }
  if (process.env.SSH_AUTH_SOCK) opts.agent = process.env.SSH_AUTH_SOCK;
  return opts;
}

/** The Clash API loopback endpoint on the remote server. */
export const REMOTE_CLASH_HOST = "127.0.0.1";
export const REMOTE_CLASH_PORT = 9090;

/** Bind a loopback port for the tunnel listener. */
function listenLoopback(preferred?: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(preferred ?? 0, "127.0.0.1", () => {
      srv.removeListener("error", reject);
      resolve(srv);
    });
  });
}

/**
 * Pipe one accepted loopback socket through an SSH direct-tcpip channel.
 */
function forwardSocket(t: TunnelInternal, sock: net.Socket): void {
  const conn = t.client;
  if (!conn) {
    sock.destroy();
    return;
  }
  const srcAddr = sock.remoteAddress ?? "127.0.0.1";
  const srcPort = sock.remotePort ?? 0;
  // HTTP clients (the Clash API poller) usually write their request the
  // moment the loopback connect resolves — before forwardOut's callback
  // returns. Buffer that early data and flush it into the channel once it
  // opens, otherwise the request is silently lost and reads hang.
  const pending: (string | Buffer)[] = [];
  let opened = false;
  sock.on("data", (chunk) => {
    if (!opened) pending.push(chunk);
  });
  conn.forwardOut(
    srcAddr,
    srcPort,
    REMOTE_CLASH_HOST,
    REMOTE_CLASH_PORT,
    (err, stream) => {
      if (err || !stream) {
        sock.destroy();
        return;
      }
      opened = true;
      sock.removeAllListeners("data");
      for (const chunk of pending) stream.write(Buffer.from(chunk));
      stream.pipe(sock);
      sock.pipe(stream);
      const closeBoth = () => {
        try { stream.close(); } catch { /* ignore */ }
        sock.destroy();
      };
      stream.on("close", closeBoth);
      sock.on("close", closeBoth);
      stream.on("error", closeBoth);
      sock.on("error", closeBoth);
    },
  );
}

/**
 * Open (or re-open) the SSH forwarding connection for one tunnel.
 * Errors never throw — they land in TunnelState.lastError and the
 * reconnect loop keeps trying with backoff.
 */
async function connectTunnel(t: TunnelInternal): Promise<void> {
  if (t.stopped || t.connecting) return;
  t.connecting = true;
  t.state = {
    ...t.state,
    status: t.state.lastConnectedAt ? "reconnecting" : "connecting",
    lastError: null,
  };

  const client = new Client();
  t.client = client;

  const fail = (err: string) => {
    try { client.end(); } catch { /* ignore */ }
    if (t.client === client) t.client = null;
    t.connecting = false;
    if (t.stopped) return;
    t.state = { ...t.state, status: "reconnecting", lastError: err };
    scheduleReconnect(t);
  };

  client
    .on("error", (err) => fail(err.message))
    .on("close", () => {
      if (t.client === client) t.client = null;
      t.connecting = false;
      if (t.stopped) return;
      // unexpected close -> reconnect with backoff
      t.state = { ...t.state, status: "reconnecting" };
      scheduleReconnect(t);
    })
    .on("ready", () => {
      if (t.stopped) {
        try { client.end(); } catch { /* ignore */ }
        return;
      }
      t.connecting = false;
      t.attempts = 0;
      t.client = client;
      t.state = {
        ...t.state,
        status: "connected",
        lastConnectedAt: new Date().toISOString(),
        lastError: null,
      };
    });

  try {
    client.connect(resolveConnectOpts(t.target));
  } catch (e) {
    fail((e as Error).message);
  }
}

function scheduleReconnect(t: TunnelInternal) {
  if (t.stopped || t.timer) return;
  const delay = Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * 2 ** t.attempts);
  t.attempts += 1;
  t.timer = setTimeout(() => {
    t.timer = null;
    void connectTunnel(t);
  }, delay);
}

/**
 * Ensure a tunnel for this server: bind the loopback listener (once, giving
 * a stable port) and connect the SSH client. Resolves with the current
 * state after the first connect attempt settles or `timeoutMs` elapses —
 * callers read the returned state, never assume success.
 */
export async function ensureTunnel(
  target: TunnelTarget & { preferredPort?: number },
  timeoutMs = 15_000,
): Promise<TunnelState> {
  let t = tunnels.get(target.serverId);
  if (!t) {
    let listener: net.Server;
    try {
      listener = await listenLoopback(target.preferredPort);
    } catch (e) {
      return {
        serverId: target.serverId,
        localPort: null,
        status: "error",
        lastConnectedAt: null,
        lastError: `本地端口监听失败：${(e as Error).message}`,
      };
    }
    const created: TunnelInternal = {
      state: {
        serverId: target.serverId,
        localPort: null,
        status: "connecting",
        lastConnectedAt: null,
        lastError: null,
      },
      target: { serverId: target.serverId, host: target.host, port: target.port, username: target.username },
      listener,
      client: null,
      connecting: false,
      stopped: false,
      attempts: 0,
      timer: null,
    };
    const addr = listener.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    created.state.localPort = port;
    listener.on("connection", (sock) => forwardSocket(created, sock));
    tunnels.set(target.serverId, created);
    t = created;
    void connectTunnel(created);
  } else if (t.stopped) {
    t.stopped = false;
    t.attempts = 0;
    if (!t.client && !t.connecting) void connectTunnel(t);
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const cur = tunnels.get(target.serverId)?.state;
    if (cur?.status === "connected") return cur;
    await new Promise((r) => setTimeout(r, 200));
  }
  return tunnels.get(target.serverId)!.state;
}

/** Latest known state of one tunnel (or null when never ensured). */
export function tunnelState(serverId: string): TunnelState | null {
  return tunnels.get(serverId)?.state ?? null;
}

export function allTunnelStates(): TunnelState[] {
  return [...tunnels.values()].map((t) => t.state);
}

/**
 * Open one raw TCP connection through the tunnel's loopback listener.
 * Used by the Clash HTTP client (REST calls and close-connection DELETE)
 * and by the log collector's /logs stream (via the re-export below).
 */
export function tunnelSocket(
  serverId: string,
  cb: (socket: net.Socket | null, error?: Error) => void,
): void {
  const t = tunnels.get(serverId);
  const port = t?.state.localPort;
  if (t && port && t.state.status === "connected") {
    const sock = net.connect({ host: "127.0.0.1", port });
    sock.once("connect", () => {
      // `timeout` is an inactivity timer — an idle /logs stream must not be
      // killed by it, so disable it once the connection is established.
      sock.setTimeout(0);
      cb(sock);
    });
    sock.once("error", (err) => {
      sock.destroy();
      cb(null, err);
    });
    return;
  }
  // No SSH tunnel for this server: local servers run their Clash API on
  // this host's loopback, so connect directly to it.
  const [row] = getDb().select().from(servers).where(eq(servers.id, serverId)).all();
  if (row?.type === "local") {
    const sock = net.connect({ host: "127.0.0.1", port: REMOTE_CLASH_PORT });
    sock.once("connect", () => {
      sock.setTimeout(0);
      cb(sock);
    });
    sock.once("error", (err) => {
      sock.destroy();
      cb(null, err);
    });
    return;
  }
  cb(null, new Error("监控隧道未连接"));
}

/** Close the tunnel and forget it (server deleted / explicit stop). */
export async function stopTunnel(serverId: string): Promise<void> {
  const t = tunnels.get(serverId);
  if (!t) return;
  t.stopped = true;
  if (t.timer) {
    clearTimeout(t.timer);
    t.timer = null;
  }
  if (t.client) {
    try { t.client.end(); } catch { /* ignore */ }
    t.client = null;
  }
  if (t.listener) {
    await new Promise<void>((resolve) => t.listener!.close(() => resolve()));
    t.listener = null;
  }
  tunnels.delete(serverId);
}
