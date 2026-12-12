import type { Context, Hono } from "hono";
import * as c from "../../core/contracts/mail-forwarding.ts";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../env.ts";
import * as policy from "../mail-forwarding.ts";
import {
  retryForwardDelivery,
  resolveUnknownForwardDelivery,
  reviewHeldForwardDelivery,
} from "../forward-delivery.ts";
import {
  requireAdmin,
  requireMembership,
  requireSession,
  rateLimit,
  sessionUser,
} from "../middleware/session.ts";
import { enqueueMailJob } from "../mail-jobs.ts";
import { handle } from "./handle.ts";

/** Confirmation emails go to outside addresses; only an account whose own email
 * is verified may cause them. */
function requireVerifiedSender(ctx: Context<AppEnv>) {
  if (!sessionUser(ctx).emailVerified)
    throw new HTTPException(403, {
      message: "Verify your account email before sending forwarding confirmations.",
    });
}

export function mailForwardingRoutes(app: Hono<AppEnv>) {
  const guards = [requireSession, requireMembership, requireAdmin] as const;
  const limit = rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-forwarding");
  handle(app, c.listForwardDestinations, ...guards, (ctx, { query }) =>
    policy.listForwardDestinations(ctx.var.db, ctx.var.membership.organizationId, query.cursor),
  );
  handle(app, c.getForwardDestination, ...guards, async (ctx, { params }) => ({
    destination: await policy.ownedForwardDestination(
      ctx.var.db,
      ctx.var.membership.organizationId,
      params.id,
    ),
  }));
  handle(app, c.createForwardDestination, ...guards, limit, async (ctx, { body }) => {
    requireVerifiedSender(ctx);
    const destination = await policy.createForwardDestination(
      { ...ctx.env, APP_URL: ctx.env.APP_URL || new URL(ctx.req.url).origin },
      ctx.var.membership.organizationId,
      body,
      ctx.var.email,
    );
    ctx.var.event.set({
      forwardDestinationId: destination.id,
      forwardDestinationState: destination.state,
    });
    return { destination };
  });
  handle(app, c.resendForwardDestination, ...guards, limit, async (ctx, { params, body }) => {
    requireVerifiedSender(ctx);
    const destination = await policy.resendForwardDestination(
      { ...ctx.env, APP_URL: ctx.env.APP_URL || new URL(ctx.req.url).origin },
      ctx.var.membership.organizationId,
      params.id,
      body.revision,
      ctx.var.email,
    );
    ctx.var.event.set({
      forwardDestinationId: destination.id,
      forwardDestinationState: destination.state,
    });
    return { destination };
  });
  handle(app, c.disableForwardDestination, ...guards, limit, async (ctx, { params, body }) => {
    const destination = await policy.disableForwardDestination(
      ctx.var.db,
      ctx.var.membership.organizationId,
      params.id,
      body.revision,
      ctx.env,
    );
    ctx.var.event.set({
      forwardDestinationId: destination.id,
      forwardDestinationState: destination.state,
    });
    return { destination };
  });
  handle(app, c.confirmForwardDestination, limit, async (ctx, { body }) => {
    const result = await policy.confirmForwardDestination(ctx.env, body.token);
    ctx.var.event.set({ forwardDestinationConfirmed: true });
    return result;
  });
  handle(app, c.listForwardRules, ...guards, (ctx, { query }) =>
    policy.listForwardRules(
      ctx.var.db,
      ctx.var.membership.organizationId,
      query.cursor,
      query.mailboxId,
    ),
  );
  handle(app, c.getForwardRule, ...guards, async (ctx, { params }) => ({
    rule: await policy.ownedForwardRule(ctx.var.db, ctx.var.membership.organizationId, params.id),
  }));
  handle(app, c.createForwardRule, ...guards, limit, async (ctx, { body }) => {
    const rule = await policy.createForwardRule(ctx.env, ctx.var.membership.organizationId, body);
    ctx.var.event.set({ forwardRuleId: rule.id, forwardRuleEnabled: rule.enabled });
    return { rule };
  });
  handle(app, c.updateForwardRule, ...guards, limit, async (ctx, { params, body }) => {
    const rule = await policy.updateForwardRule(
      ctx.var.db,
      ctx.var.membership.organizationId,
      params.id,
      body,
      policy.platformForwardDomains(ctx.env),
    );
    ctx.var.event.set({ forwardRuleId: rule.id, forwardRuleEnabled: rule.enabled });
    return { rule };
  });
  handle(app, c.removeForwardRule, ...guards, limit, async (ctx, { params, body }) => {
    const result = await policy.removeForwardRule(
      ctx.var.db,
      ctx.var.membership.organizationId,
      params.id,
      body.revision,
      ctx.env,
    );
    ctx.var.event.set({ forwardRuleId: params.id, forwardRuleRemoved: true });
    return result;
  });
  handle(app, c.listForwardDeliveries, ...guards, (ctx, { query }) =>
    policy.listForwardDeliveries(
      ctx.var.db,
      ctx.var.membership.organizationId,
      query.cursor,
      query.mailboxId,
    ),
  );
  // A copy made due here is sent by the queue in seconds; the minute cron
  // remains the fallback when no queue is bound or the send fails (ADR 0166).
  const dispatch = (ctx: Context<AppEnv>, delivery: { id: string; state: string }) =>
    delivery.state === "pending"
      ? enqueueMailJob(
          ctx.env,
          {
            kind: "forward",
            organizationId: ctx.var.membership.organizationId,
            deliveryIds: [delivery.id],
          },
          ctx.var.log,
        )
      : false;
  handle(app, c.retryForwardDelivery, ...guards, limit, async (ctx, { params, body }) => {
    const delivery = await retryForwardDelivery(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      body.revision,
    );
    await dispatch(ctx, delivery);
    return { delivery };
  });
  handle(app, c.reviewForwardDelivery, ...guards, limit, async (ctx, { params, body }) => {
    const delivery = await reviewHeldForwardDelivery(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      body,
    );
    ctx.var.event.set({ forwardDeliveryId: delivery.id, forwardDeliveryState: delivery.state });
    await dispatch(ctx, delivery);
    return { delivery };
  });
  handle(app, c.resolveForwardDelivery, ...guards, limit, async (ctx, { params, body }) => ({
    delivery: await resolveUnknownForwardDelivery(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      body,
    ),
  }));
}
