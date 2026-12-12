import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import * as contracts from "../../core/contracts/push.ts";
import type { AppEnv } from "../env.ts";
import { requireSession, sessionUser } from "../middleware/session.ts";
import {
  findPushSubscription,
  listCapturedPushes,
  pushAvailable,
  pushKeys,
  pushSubscriptionProblem,
  removePushSubscription,
  savePushSubscription,
} from "../push.ts";
import { handle } from "./handle.ts";

/**
 * New-mail notifications for one browser (ADR 0223). Subscriptions belong to
 * the signed-in account: every query is keyed by `sessionUser(c).id`, and no
 * response carries an endpoint or a key. Workspace membership is not asked
 * here; it decides who is notified when a message arrives.
 */
export function pushRoutes(app: Hono<AppEnv>) {
  handle(app, contracts.getPushStatus, requireSession, async (c) => {
    const keys = await pushKeys(c.env);
    return { available: keys !== null, publicKey: keys?.publicKey ?? null };
  });
  handle(app, contracts.putPushSubscription, requireSession, async (c, { body }) => {
    // Closed until the environment names its key pair (docs/notifications.md).
    if (!pushAvailable(c.env))
      throw new HTTPException(503, { message: "Notifications are not available." });
    // The server will call this URL, so only known push services are accepted.
    const problem = await pushSubscriptionProblem(body);
    if (problem) throw new HTTPException(422, { message: problem });
    const subscription = await savePushSubscription(c.env.DB, sessionUser(c).id, body);
    c.var.event.set({ pushSubscription: "saved" });
    return { subscription };
  });
  // Reading and removing your own subscription work even while sending is closed.
  handle(app, contracts.findPushSubscription, requireSession, async (c, { body }) => ({
    subscription: await findPushSubscription(c.env.DB, sessionUser(c).id, body.endpoint),
  }));
  handle(app, contracts.deletePushSubscription, requireSession, async (c, { params }) => {
    if (!(await removePushSubscription(c.env.DB, sessionUser(c).id, params.id)))
      throw new HTTPException(404, { message: "Not found." });
    c.var.event.set({ pushSubscription: "removed" });
    return { deleted: true as const };
  });
  // Development only, and only the caller's own: what the recording sender kept.
  handle(app, contracts.listDevPushes, requireSession, async (c) => {
    if (c.env.APP_ENV !== "development") throw new HTTPException(404, { message: "Not found." });
    return { notifications: await listCapturedPushes(c.env.DB, sessionUser(c).id) };
  });
}
