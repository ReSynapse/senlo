import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { mailLivePath } from "../../core/contracts/mail.ts";
import type { AppEnv } from "../env.ts";
import { connectMailLive } from "../mail-live.ts";
import { requireMembership, requireSession } from "../middleware/session.ts";

/** Opens the workspace's live mail signal socket (ADR 0216). The session and
 * membership are checked here on every connection; the object never sees
 * cookies and sends nothing but "mail changed". */
export function mailLiveRoutes(app: Hono<AppEnv>) {
  app.get(mailLivePath, requireSession, requireMembership, async (c) => {
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket")
      throw new HTTPException(426, { message: "Open this address as a WebSocket." });
    // Browsers send cookies on cross-site WebSocket handshakes; only our pages may connect.
    const origin = c.req.header("origin");
    const auth = await c.var.auth.$context;
    if (
      (origin && !auth.isTrustedOrigin(origin, { allowRelativePaths: false })) ||
      c.req.header("sec-fetch-site") === "cross-site"
    )
      throw new HTTPException(403, { message: "Untrusted request origin." });
    const namespace = c.env.MAIL_LIVE;
    if (!namespace) throw new HTTPException(503, { message: "Live mail is unavailable." });
    const response = await connectMailLive(namespace, c.var.membership.organizationId);
    if (!response.webSocket)
      throw new HTTPException(503, { message: "Live mail is busy. Try again shortly." });
    // A fresh response keeps headers mutable for the shared /api middleware.
    return new Response(null, { status: 101, webSocket: response.webSocket });
  });
}
