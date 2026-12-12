import { createPolarCore, errors } from "@polar-sh/sdk/2026-10";
import { createCheckouts } from "@polar-sh/sdk/2026-10/services/checkouts";
import { createCustomerSessions } from "@polar-sh/sdk/2026-10/services/customer_sessions";
import {
  createCustomers,
  deleteExternalCustomers,
  getStateExternalCustomers,
} from "@polar-sh/sdk/2026-10/services/customers";
import type { AppBindings } from "../env.ts";
import { assertLiveService } from "../recovery-mode.ts";

/**
 * The Polar calls this app makes. Built from the SDK's per-function entries:
 * the full client pulls every service into the Worker bundle. Tests pass a
 * fake through `createApp({ polar })`.
 */
export interface PolarClient {
  createCustomer: ReturnType<typeof createCustomers>;
  createCheckout: ReturnType<typeof createCheckouts>;
  createCustomerSession: ReturnType<typeof createCustomerSessions>;
  getCustomerState: ReturnType<typeof getStateExternalCustomers>;
  /** By external ID (the organization ID), after its workspace is deleted. */
  deleteCustomer: ReturnType<typeof deleteExternalCustomers>;
}
/** Injected and preconstructed clients obey the same call-time quarantine. */
export function guardPolarClient(env: AppBindings, client: PolarClient): PolarClient {
  assertLiveService(env);
  return {
    createCustomer: async (...args) => {
      assertLiveService(env);
      await env.securityDispatch?.();
      return client.createCustomer(...args);
    },
    createCheckout: async (...args) => {
      assertLiveService(env);
      await env.securityDispatch?.();
      return client.createCheckout(...args);
    },
    createCustomerSession: async (...args) => {
      assertLiveService(env);
      await env.securityDispatch?.();
      return client.createCustomerSession(...args);
    },
    getCustomerState: async (...args) => {
      assertLiveService(env);
      await env.securityDispatch?.();
      return client.getCustomerState(...args);
    },
    deleteCustomer: async (...args) => {
      assertLiveService(env);
      await env.securityDispatch?.();
      return client.deleteCustomer(...args);
    },
  };
}

/** Product ID → plan name for this environment, from product.json. */
export function productPlans(env: AppBindings): Map<string, string> {
  const map = new Map<string, string>();
  for (const [plan, productId] of Object.entries(env.POLAR_PRODUCTS ?? {})) {
    if (productId) map.set(productId, plan);
  }
  return map;
}

/** Billing is on when a product ID and both Polar secrets are configured. */
export function billingConfigured(env: AppBindings): boolean {
  return productPlans(env).size > 0 && !!env.POLAR_ACCESS_TOKEN && !!env.POLAR_WEBHOOK_SECRET;
}

export function createPolarClient(env: AppBindings): PolarClient | null {
  assertLiveService(env);
  if (!billingConfigured(env) || !env.POLAR_ACCESS_TOKEN) return null;
  const core = createPolarCore({
    accessToken: env.POLAR_ACCESS_TOKEN,
    // Anything but an explicit "production" talks to the sandbox.
    environment: env.POLAR_SERVER === "production" ? "production" : "sandbox",
    timeout: 15,
  });
  return guardPolarClient(env, {
    createCustomer: createCustomers(core),
    createCheckout: createCheckouts(core),
    createCustomerSession: createCustomerSessions(core),
    getCustomerState: getStateExternalCustomers(core),
    deleteCustomer: deleteExternalCustomers(core),
  });
}

/** Polar answered 404: e.g. no customer exists yet for this organization. */
export function isNotFound(error: unknown): boolean {
  if (error instanceof errors.ResourceNotFound) return true;
  const status =
    (error as { statusCode?: unknown; status?: unknown } | null)?.statusCode ??
    (error as { status?: unknown } | null)?.status;
  return status === 404;
}
