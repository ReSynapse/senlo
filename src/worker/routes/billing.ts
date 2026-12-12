import { webhooks } from "@polar-sh/sdk/2026-10";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { eq } from "drizzle-orm";
import {
  getBilling,
  openBillingPortal,
  startCheckout,
  syncBilling,
  type Billing,
} from "../../core/contracts/billing.ts";
import { organization, webhookEvent } from "../db/schema/index.ts";
import type { AppEnv } from "../env.ts";
import {
  billingConfigured,
  createPolarClient,
  guardPolarClient,
  isNotFound,
  productPlans,
  type PolarClient,
} from "../billing/polar.ts";
import { getEntitlement, upsertCustomerState } from "../billing/state.ts";
import { workspaceStorage } from "../storage-quota.ts";
import {
  rateLimit,
  requireAdmin,
  requireMembership,
  requireSession,
} from "../middleware/session.ts";
import { errorSummary } from "../observability/log.ts";
import { errorBody } from "../observability/middleware.ts";
import { AccountProtectionError } from "../account-security-error.ts";
import { handle } from "./handle.ts";
import { assertLiveService } from "../recovery-mode.ts";

function isAdmin(role: string) {
  return role.split(",").some((part) => part === "owner" || part === "admin");
}

async function billingView(c: Context<AppEnv>): Promise<Billing> {
  assertLiveService(c.env);
  const { organizationId, role } = c.var.membership;
  const [entitlement, storage] = await Promise.all([
    getEntitlement(c.var.db, organizationId),
    workspaceStorage(c.env, organizationId),
  ]);
  const row = entitlement.row;
  return {
    plan: entitlement.plan,
    status: row?.status ?? null,
    renewsAt: row?.currentPeriodEnd?.toISOString() ?? null,
    cancelAtPeriodEnd: row?.cancelAtPeriodEnd ?? false,
    storage,
    available: billingConfigured(c.env),
    canManage: isAdmin(role),
  };
}

function appOrigin(c: Context<AppEnv>) {
  return c.env.APP_URL || new URL(c.req.url).origin;
}

export type PolarFactory = (env: AppEnv["Bindings"]) => PolarClient | null;

/**
 * A failed Polar call becomes a generic 502. The SDK puts the response body
 * (which can echo the workspace name) or 5xx text in the error message, so
 * only the class and status are logged, at error: a bad token or outage needs
 * fixing. Controlled refusals (recovery mode, account protection) pass through.
 */
function polarFailure(c: Context<AppEnv>, operation: string, error: unknown) {
  if (error instanceof HTTPException || error instanceof AccountProtectionError) return error;
  c.var.log.error("billing.polar_failed", { operation, ...errorSummary(error) });
  return new HTTPException(502, {
    message: "Billing is unavailable right now. Try again shortly.",
  });
}

/**
 * Reads the organization's state from Polar and stores it. Returns null when
 * Polar has no customer for it yet; any other Polar failure is a 502.
 */
async function refreshFromPolar(c: Context<AppEnv>, polar: PolarClient, organizationId: string) {
  assertLiveService(c.env);
  // Stamped before the read: a webhook applied meanwhile is newer and wins.
  const readAt = new Date();
  let state: Awaited<ReturnType<PolarClient["getCustomerState"]>>;
  try {
    state = await polar.getCustomerState(organizationId);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw polarFailure(c, "customer_state", error);
  }
  assertLiveService(c.env);
  await upsertCustomerState(c.var.db, organizationId, state, productPlans(c.env), readAt);
  return state;
}

export function billingRoutes(app: Hono<AppEnv>, polarFactory: PolarFactory = createPolarClient) {
  const live: MiddlewareHandler<AppEnv> = async (c, next) => {
    assertLiveService(c.env);
    await next();
  };
  function polarOr503(c: Context<AppEnv>) {
    assertLiveService(c.env);
    const polar = billingConfigured(c.env) ? polarFactory(c.env) : null;
    if (!polar) throw new HTTPException(503, { message: "Billing is not configured here." });
    return guardPolarClient(c.env, polar);
  }
  // Each call reaches Polar's API; keep a member from hammering it.
  const limit = rateLimit((env) => env.AUTH_RATE_LIMITER, "billing");

  handle(app, getBilling, live, requireSession, requireMembership, (c) => billingView(c));

  handle(
    app,
    startCheckout,
    live,
    limit,
    requireSession,
    requireMembership,
    requireAdmin,
    async (c, { body }) => {
      const polar = polarOr503(c);
      const productId = c.env.POLAR_PRODUCTS?.[body.plan];
      if (!productId) throw new HTTPException(503, { message: "This plan is not for sale here." });
      const { organizationId } = c.var.membership;

      // Ask Polar, not the local row: a missed webhook or a second admin's
      // checkout must not lead to a second subscription.
      const state = await refreshFromPolar(c, polar, organizationId);
      if (state && state.active_subscriptions.length > 0) {
        throw new HTTPException(409, {
          message: "Already subscribed. Change plans in the billing portal.",
        });
      }
      if (!state) {
        assertLiveService(c.env);
        // The organization is a Polar *team* customer keyed by its ID. Creating
        // it here (rather than letting checkout derive one from the payer's
        // email) keeps two organizations with the same admin apart: Polar
        // customer emails are unique per account.
        const [org] = await c.var.db
          .select({ name: organization.name })
          .from(organization)
          .where(eq(organization.id, organizationId));
        try {
          await polar.createCustomer({
            type: "team",
            external_id: organizationId,
            name: org?.name ?? null,
          });
        } catch (error) {
          // A concurrent checkout may have created it; anything else is real.
          if (!(await refreshFromPolar(c, polar, organizationId)))
            throw polarFailure(c, "create_customer", error);
        }
      }

      const origin = appOrigin(c);
      const checkout = await polar
        .createCheckout({
          products: [productId],
          external_customer_id: organizationId,
          metadata: { organizationId },
          success_url: `${origin}/app/billing?checkout=success`,
          return_url: `${origin}/app/billing`,
        })
        .catch((error: unknown) => {
          throw polarFailure(c, "create_checkout", error);
        });
      c.var.event.set({ checkoutPlan: body.plan });
      return { url: checkout.url };
    },
  );

  handle(
    app,
    openBillingPortal,
    live,
    limit,
    requireSession,
    requireMembership,
    requireAdmin,
    async (c) => {
      const polar = polarOr503(c);
      const { organizationId } = c.var.membership;
      const current = await getEntitlement(c.var.db, organizationId);
      if (!current.row?.polarCustomerId && !(await refreshFromPolar(c, polar, organizationId))) {
        throw new HTTPException(409, {
          message: "There is no billing account yet. Upgrade first.",
        });
      }
      const session = await polar
        .createCustomerSession({
          external_customer_id: organizationId,
          return_url: `${appOrigin(c)}/app/billing`,
        })
        .catch((error: unknown) => {
          throw polarFailure(c, "create_customer_session", error);
        });
      return { url: session.customer_portal_url };
    },
  );

  // Reads state from Polar's API; a success redirect alone never grants a plan.
  handle(app, syncBilling, live, limit, requireSession, requireMembership, async (c) => {
    const polar = polarOr503(c);
    const state = await refreshFromPolar(c, polar, c.var.membership.organizationId);
    if (!state) c.var.event.set({ billingSync: "no_customer" });
    return billingView(c);
  });

  app.post(
    "/api/webhooks/polar",
    live,
    bodyLimit({
      maxSize: 512 * 1024,
      onError: (c) => c.json(errorBody("payload_too_large", "Payload too large."), 413),
    }),
    async (c) => {
      const secret = c.env.POLAR_WEBHOOK_SECRET;
      if (!secret || !billingConfigured(c.env)) {
        return c.json(errorBody("billing_unavailable", "Billing is not configured here."), 503);
      }
      // Verification needs the untouched body, so this route reads text, not JSON.
      const body = await c.req.text();
      let event: Awaited<ReturnType<typeof webhooks.validateEvent>>;
      try {
        event = await webhooks.validateEvent(
          body,
          {
            "webhook-id": c.req.header("webhook-id") ?? "",
            "webhook-timestamp": c.req.header("webhook-timestamp") ?? "",
            "webhook-signature": c.req.header("webhook-signature") ?? "",
          },
          secret,
        );
      } catch (error) {
        if (error instanceof webhooks.PolarWebhookVerificationError) {
          c.var.log.warn("billing.webhook_rejected", { reason: "signature" });
          return c.json(errorBody("invalid_signature", "Invalid signature."), 403);
        }
        if (error instanceof webhooks.PolarWebhookUnknownTypeError) {
          // Signed but not modelled by this API version: acknowledge so Polar
          // stops retrying. Subscribe only to the events this app handles.
          return c.json({ received: true }, 202);
        }
        return c.json(errorBody("invalid_payload", "Invalid payload."), 400);
      }

      assertLiveService(c.env);
      const id = `polar:${c.req.header("webhook-id")}`;
      const db = c.var.db;
      c.var.event.set({ webhookType: event.type });
      const [seen] = await db
        .select({ id: webhookEvent.id })
        .from(webhookEvent)
        .where(eq(webhookEvent.id, id));
      if (seen) return c.json({ received: true, duplicate: true }, 202);

      const record = db
        .insert(webhookEvent)
        .values({ id, type: event.type, receivedAt: new Date() });
      let write: Promise<unknown> = record;
      if (event.type === "customer.state_changed") {
        const organizationId = event.data.external_id ?? "";
        const [known] = organizationId
          ? await db
              .select({ id: organization.id })
              .from(organization)
              .where(eq(organization.id, organizationId))
          : [];
        if (known) {
          // One batch: the idempotency record and the state change commit
          // together, so a failure leaves neither and Polar's retry reapplies.
          const at = new Date(event.timestamp);
          const plans = productPlans(c.env);
          write = db.batch([
            record,
            upsertCustomerState(db, organizationId, event.data, plans, at),
          ]);
          c.var.event.set({ organizationId });
        } else {
          c.var.log.warn("billing.unknown_customer", { polarCustomerId: event.data.id });
        }
      }
      try {
        assertLiveService(c.env);
        await write;
      } catch (error) {
        assertLiveService(c.env);
        // A concurrent delivery of the same event may have recorded it first.
        const [raced] = await db
          .select({ id: webhookEvent.id })
          .from(webhookEvent)
          .where(eq(webhookEvent.id, id));
        if (raced) return c.json({ received: true, duplicate: true }, 202);
        throw error;
      }
      return c.json({ received: true }, 202);
    },
  );
}
