import type { Hono } from "hono";
import * as c from "../../core/contracts/mail-send.ts";
import type { AppEnv } from "../env.ts";
import * as attempts from "../mail-send-attempts.ts";
import {
  requireAdmin,
  requireMembership,
  requireSession,
  rateLimit,
  sessionUser,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";
export function mailSendRoutes(app: Hono<AppEnv>) {
  const guards = [requireSession, requireMembership] as const;
  const limit = rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-write");
  handle(app, c.getSendAttempt, ...guards, (ctx, { params }) =>
    attempts.sendReceipt(ctx.var.db, ctx.var.membership.organizationId, params.id),
  );
  handle(app, c.listSendAttempts, ...guards, (ctx, { params, query }) =>
    attempts.listSendAttempts(
      ctx.var.db,
      ctx.var.membership.organizationId,
      params.id,
      query.cursor,
    ),
  );
  handle(
    app,
    c.reviewSendAttempt,
    ...guards,
    requireAdmin,
    limit,
    async (ctx, { params, body }) => {
      const result = await attempts.reviewSendAttempt(
        ctx.env,
        ctx.var.membership.organizationId,
        params.id,
        sessionUser(ctx).id,
        body,
      );
      ctx.var.event.set({
        sendAttemptId: result.attempt.id,
        sendAttemptState: result.attempt.state,
      });
      return result;
    },
  );
  handle(
    app,
    c.adoptUnknownSendAttempt,
    ...guards,
    requireAdmin,
    limit,
    async (ctx, { params, body }) => {
      const result = await attempts.adoptUnknownSendAttempt(
        ctx.env,
        ctx.var.membership.organizationId,
        params.id,
        sessionUser(ctx).id,
        body.intentId,
      );
      ctx.var.event.set({
        sendAttemptId: result.attempt.id,
        sendAttemptState: result.attempt.state,
      });
      return result;
    },
  );
}
