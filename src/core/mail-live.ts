import { mailLiveSignal } from "./contracts/mail.ts";

/** Events a platform socket reports to the live client. */
export interface LiveSocketEvents {
  open(): void;
  message(data: unknown): void;
  /** Closed or failed; the client reconnects. */
  close(): void;
}

/** A platform socket (browser or React Native WebSocket) adapted by the caller. */
export interface LiveSocket {
  send(data: string): void;
  close(): void;
}

export interface MailLiveOptions {
  /** Opens a socket to `mailLivePath` on the app origin and reports its events. */
  open(events: LiveSocketEvents): LiveSocket;
  /** A "mail changed" signal arrived. */
  onChange(): void;
  /** The link came back after a gap; signals may have been missed. */
  onReconnect(): void;
  heartbeatMs?: number;
  /** A socket that has not opened by then is abandoned and retried. */
  connectTimeoutMs?: number;
  /** How long `check()` waits for a reply before reconnecting. */
  probeMs?: number;
  maxBackoffMs?: number;
  random?: () => number;
}

export interface MailLiveConnection {
  start(): void;
  stop(): void;
  /** The page came back (focus, visible, online, wake): prove the link now
   * instead of waiting for the next heartbeat. A socket that went silent while
   * the device slept reconnects within `probeMs`; a pending retry runs at once. */
  check(): void;
}

/** Live mail signals (ADR 0216): one socket, a heartbeat the server answers
 * without waking, and jittered reconnects. Signals carry no content; callers
 * reread mail through the ordinary API. */
export function createMailLive(options: MailLiveOptions): MailLiveConnection {
  const heartbeatMs = options.heartbeatMs ?? 30_000,
    connectTimeoutMs = options.connectTimeoutMs ?? 10_000,
    probeMs = options.probeMs ?? 5_000,
    maxBackoffMs = options.maxBackoffMs ?? 60_000,
    random = options.random ?? Math.random;
  let socket: LiveSocket | null = null,
    running = false,
    connectedOnce = false,
    failures = 0,
    opened = false,
    lastHeard = 0,
    reconnectTimer: ReturnType<typeof setTimeout> | undefined,
    connectTimer: ReturnType<typeof setTimeout> | undefined,
    probeTimer: ReturnType<typeof setTimeout> | undefined,
    heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  function clearTimers() {
    clearTimeout(reconnectTimer);
    clearTimeout(connectTimer);
    clearTimeout(probeTimer);
    clearInterval(heartbeatTimer);
    reconnectTimer = connectTimer = probeTimer = heartbeatTimer = undefined;
  }
  function drop() {
    const current = socket;
    socket = null;
    opened = false;
    clearTimers();
    try {
      current?.close();
    } catch {
      // Already closed.
    }
  }
  function scheduleReconnect() {
    drop();
    if (!running) return;
    const ceiling = Math.min(maxBackoffMs, 1_000 * 2 ** Math.min(failures, 10));
    failures++;
    reconnectTimer = setTimeout(connect, ceiling / 2 + random() * (ceiling / 2));
  }
  function connect() {
    reconnectTimer = undefined;
    if (!running) return;
    let current: LiveSocket | null = null;
    // Events from a socket this client has since dropped are ignored.
    const live = () => current !== null && socket === current;
    const events: LiveSocketEvents = {
      open() {
        if (!live()) return;
        clearTimeout(connectTimer);
        connectTimer = undefined;
        opened = true;
        failures = 0;
        lastHeard = Date.now();
        // Any message, including "pong", proves the link; two silent beats end it.
        heartbeatTimer = setInterval(() => {
          if (Date.now() - lastHeard > heartbeatMs * 2) return scheduleReconnect();
          try {
            current?.send("ping");
          } catch {
            scheduleReconnect();
          }
        }, heartbeatMs);
        if (connectedOnce) options.onReconnect();
        connectedOnce = true;
      },
      message(data) {
        if (!live()) return;
        lastHeard = Date.now();
        if (typeof data !== "string" || data === "pong") return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          return;
        }
        if (mailLiveSignal.safeParse(parsed).success) options.onChange();
      },
      close() {
        if (live()) scheduleReconnect();
      },
    };
    try {
      current = socket = options.open(events);
    } catch {
      return scheduleReconnect();
    }
    // A connect attempt made as the network drops (sleep, Wi-Fi change) can
    // hang without a close event; give up on it and try again.
    connectTimer = setTimeout(() => {
      if (live() && !opened) scheduleReconnect();
    }, connectTimeoutMs);
  }

  return {
    start() {
      if (running) return;
      running = true;
      failures = 0;
      connect();
    },
    stop() {
      running = false;
      drop();
    },
    check() {
      if (!running) return;
      if (!socket) {
        // Waiting out a backoff: try now. Failures keep counting, so a server
        // that is still down is retried no faster than the page is revisited.
        clearTimeout(reconnectTimer);
        return connect();
      }
      if (!opened || probeTimer !== undefined) return;
      const sentAt = Date.now(),
        current = socket;
      try {
        current.send("ping");
      } catch {
        return scheduleReconnect();
      }
      probeTimer = setTimeout(() => {
        probeTimer = undefined;
        if (socket === current && lastHeard < sentAt) scheduleReconnect();
      }, probeMs);
    },
  };
}
