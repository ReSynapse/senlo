import type { Hono } from "hono";
import * as c from "../../core/contracts/mail-filters.ts";
import type { AppEnv } from "../env.ts";
import { dispatchAutomationCalls, retryAutomationCall } from "../automation-calls.ts";
import * as filters from "../mail-filters.ts";
import {
  rateLimit,
  requireAdmin,
  requireMembership,
  requireSession,
  sessionUser,
} from "../middleware/session.ts";
import { errorSummary } from "../observability/log.ts";
import { handle } from "./handle.ts";

// ADR 0233, 0251: every member sees the automations that act on the
// workspace's mail; owners and admins change them, because an automation can
// move mail to Trash or send it to an endpoint. Endpoint addresses and secrets
// are content: they are never logged or set on the request event.
export function mailFilterRoutes(app: Hono<AppEnv>) {
  const member = [requireSession, requireMembership] as const,
    guards = [...member, requireAdmin] as const;
  const limit = rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-filters");
  handle(app, c.listMailFilters, ...member, async (ctx) => {
    const canManage = ctx.var.membership.role
      .split(",")
      .some((part) => part === "owner" || part === "admin");
    return {
      filters: await filters.listMailFilters(ctx.var.db, ctx.var.membership.organizationId, {
        redact: !canManage,
      }),
      canManage,
    };
  });
  handle(app, c.createMailFilter, ...guards, limit, async (ctx, { body }) => {
    const saved = await filters.createMailFilter(
      ctx.env,
      ctx.var.db,
      ctx.var.membership.organizationId,
      sessionUser(ctx).id,
      body,
    );
    ctx.var.event.set({
      mailFilterId: saved.filter.id,
      mailFilterEnabled: saved.filter.enabled,
      mailFilterEndpoint: Boolean(saved.filter.actions.endpointUrl),
    });
    return saved;
  });
  handle(app, c.reorderMailFilters, ...guards, limit, async (ctx, { body }) => ({
    filters: await filters.reorderMailFilters(
      ctx.var.db,
      ctx.var.membership.organizationId,
      sessionUser(ctx).id,
      body.ids,
    ),
  }));
  handle(app, c.updateMailFilter, ...guards, limit, async (ctx, { params, body }) => {
    const saved = await filters.updateMailFilter(
      ctx.env,
      ctx.var.db,
      ctx.var.membership.organizationId,
      sessionUser(ctx).id,
      params.id,
      body,
    );
    ctx.var.event.set({
      mailFilterId: saved.filter.id,
      mailFilterEnabled: saved.filter.enabled,
      mailFilterEndpoint: Boolean(saved.filter.actions.endpointUrl),
    });
    return saved;
  });
  handle(app, c.rotateEndpointSecret, ...guards, limit, async (ctx, { params, body }) => {
    const saved = await filters.rotateEndpointSecret(
      ctx.env,
      ctx.var.db,
      ctx.var.membership.organizationId,
      sessionUser(ctx).id,
      params.id,
      body.revision,
    );
    ctx.var.event.set({ mailFilterId: params.id, endpointSecretRotated: true });
    return saved;
  });
  handle(app, c.retryAutomationCall, ...guards, limit, async (ctx, { params }) => {
    const orgId = ctx.var.membership.organizationId;
    const call = await retryAutomationCall(ctx.var.db, orgId, sessionUser(ctx).id, params.id);
    ctx.var.event.set({ automationCallId: call.id, automationCallRetried: true });
    // Queued, or attempted after the reply; the minute sweep backs both up.
    const task = dispatchAutomationCalls(ctx.env, orgId, [call.id], ctx.var.log).catch(
      (error: unknown) =>
        ctx.var.log.warn("automation.call_dispatch_failed", {
          callId: call.id,
          ...errorSummary(error),
        }),
    );
    try {
      ctx.executionCtx.waitUntil(task);
    } catch {
      await task; // No ExecutionContext outside the Workers runtime (tests).
    }
    return { call };
  });
  handle(app, c.removeMailFilter, ...guards, limit, async (ctx, { params, body }) => {
    const result = await filters.removeMailFilter(
      ctx.var.db,
      ctx.var.membership.organizationId,
      sessionUser(ctx).id,
      params.id,
      body.revision,
      ctx.env,
    );
    ctx.var.event.set({ mailFilterId: params.id, mailFilterRemoved: true });
    return result;
  });
}
