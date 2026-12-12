import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

/**
 * The plan catalog for the billing page. Paid plans are not announced and
 * billing is hidden during the friends beta (ADR 0164), so plans carry no
 * limits and no price. The amount charged is whatever the Polar product
 * (product.json → billing.products) costs; set `price` when it is announced.
 */
export const PLANS = {
  free: {
    name: "Free",
    price: "$0",
    interval: null,
    description: "Everything ReSynapse Mail offers during the friends beta.",
    features: ["Unlimited teammates"],
  },
  pro: {
    name: "Pro",
    price: null,
    interval: null,
    description: "A paid plan. Its price and features are not announced yet.",
    features: [],
  },
} as const satisfies Record<
  string,
  {
    name: string;
    /** Display copy; null until a price is announced. */
    price: string | null;
    interval: string | null;
    description: string;
    features: readonly string[];
  }
>;

export const planIdSchema = z.enum(["free", "pro"]);
export type PlanId = z.infer<typeof planIdSchema>;
export const PAID_PLANS = ["pro"] as const satisfies readonly PlanId[];

export const billingSchema = z.object({
  plan: planIdSchema,
  /** Polar subscription status (active, trialing, past_due, ...); null on Free. */
  status: z.string().nullable(),
  renewsAt: z.iso.datetime().nullable(),
  cancelAtPeriodEnd: z.boolean(),
  /** Stored workspace content against the service-wide quota (ADR 0142). */
  storage: z.object({ usedBytes: z.number().int(), quotaBytes: z.number().int() }),
  /** False when this environment has no Polar products configured. */
  available: z.boolean(),
  /** Owners and admins can start checkout and open the billing portal. */
  canManage: z.boolean(),
});

export type Billing = z.infer<typeof billingSchema>;

export const getBilling = defineEndpoint({
  method: "GET",
  path: "/api/billing",
  response: billingSchema,
});

export const startCheckout = defineEndpoint({
  method: "POST",
  path: "/api/billing/checkout",
  body: z.object({ plan: z.enum(PAID_PLANS) }),
  response: z.object({ url: z.url() }),
});

export const openBillingPortal = defineEndpoint({
  method: "POST",
  path: "/api/billing/portal",
  response: z.object({ url: z.url() }),
});

/** Re-reads the organization's state from Polar, e.g. right after checkout. */
export const syncBilling = defineEndpoint({
  method: "POST",
  path: "/api/billing/sync",
  response: billingSchema,
});
