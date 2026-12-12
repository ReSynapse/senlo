import type { AppBindings } from "./env.ts";
import { errorSummary, type Logger } from "./observability/log.ts";

/** Live mail signals (ADR 0216). One object per workspace holds hibernating
 * WebSockets for that workspace's open mail pages and tells them "mail
 * changed". Signals carry no mail content: the page rereads D1 through its
 * ordinary routes, so response allowlists, erasure and backups are unchanged
 * and a lost or repeated signal is harmless. */

/** A socket outlives its session check by at most this; the browser reconnects
 * through the Worker, which checks the session and membership again. */
export const MAIL_LIVE_LIFETIME_MS = 30 * 60 * 1000;
/** Open mail pages per workspace; more are refused until one closes. */
export const MAIL_LIVE_MAX_SOCKETS = 100;
export const MAIL_LIVE_SIGNAL = JSON.stringify({ type: "mail.changed" });

const internalOrigin = "https://mail-live.internal";

interface SocketAttachment {
  openedAt: number;
}

function openedAt(socket: WebSocket): number {
  const attachment = socket.deserializeAttachment() as SocketAttachment | null;
  return typeof attachment?.openedAt === "number" ? attachment.openedAt : 0;
}

/** Closes sockets past their lifetime; returns the next expiry, if any remain. */
export function expireMailLiveSockets(
  ctx: Pick<DurableObjectState, "getWebSockets">,
  now: number,
): number | null {
  let next: number | null = null;
  for (const socket of ctx.getWebSockets()) {
    const expiresAt = openedAt(socket) + MAIL_LIVE_LIFETIME_MS;
    if (expiresAt <= now) {
      try {
        socket.close(4000, "Reconnect");
      } catch {
        // Already closing.
      }
    } else if (next === null || expiresAt < next) next = expiresAt;
  }
  return next;
}

/** Sends the signal to every open socket; returns how many received it. */
export function broadcastMailChanged(ctx: Pick<DurableObjectState, "getWebSockets">): number {
  let sent = 0;
  for (const socket of ctx.getWebSockets()) {
    try {
      socket.send(MAIL_LIVE_SIGNAL);
      sent++;
    } catch {
      // A closing socket; the browser reconnects and rereads.
    }
  }
  return sent;
}

/** Reachable only through `ctx.exports` (no public route): the Worker checks the
 * session and membership before forwarding an upgrade here. */
export class MailLive {
  constructor(
    private readonly ctx: DurableObjectState,
    _env: AppBindings,
  ) {
    // Heartbeats are answered without waking the object (no duration billed).
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/notify") {
      broadcastMailChanged(this.ctx);
      return new Response(null, { status: 204 });
    }
    if (url.pathname !== "/connect" || request.headers.get("upgrade") !== "websocket")
      return new Response(null, { status: 404 });
    const now = Date.now();
    expireMailLiveSockets(this.ctx, now);
    if (this.ctx.getWebSockets().length >= MAIL_LIVE_MAX_SOCKETS)
      return new Response(null, { status: 503 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ openedAt: now } satisfies SocketAttachment);
    if ((await this.ctx.storage.getAlarm()) === null)
      await this.ctx.storage.setAlarm(now + MAIL_LIVE_LIFETIME_MS);
    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm(): Promise<void> {
    const next = expireMailLiveSockets(this.ctx, Date.now());
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  /** Browsers send only "ping", which the auto-response answers. */
  webSocketMessage(): void {}

  webSocketClose(socket: WebSocket, code: number): void {
    try {
      socket.close(code === 1005 || code === 1006 ? 1000 : code, "Closed");
    } catch {
      // Already closed.
    }
  }

  webSocketError(): void {}
}

function workspaceObject(namespace: DurableObjectNamespace, organizationId: string) {
  return namespace.get(namespace.idFromName(organizationId));
}

/** Forwards a checked upgrade to the workspace's object. */
export function connectMailLive(namespace: DurableObjectNamespace, organizationId: string) {
  return workspaceObject(namespace, organizationId).fetch(`${internalOrigin}/connect`, {
    headers: { upgrade: "websocket" },
  });
}

/** Best effort after D1 commits: a failure never affects mail, and pages catch
 * up on their next focus, reconnect or manual refresh. */
export async function notifyMailChanged(env: AppBindings, organizationId: string, log: Logger) {
  const namespace = env.MAIL_LIVE;
  if (!namespace) return;
  try {
    const response = await workspaceObject(namespace, organizationId).fetch(
      `${internalOrigin}/notify`,
      { method: "POST" },
    );
    if (!response.ok) log.warn("mail.live_notify_failed", { status: response.status });
  } catch (error) {
    log.warn("mail.live_notify_failed", errorSummary(error));
  }
}
