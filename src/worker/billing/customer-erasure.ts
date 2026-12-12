import type { Context } from "hono";
import type { AppEnv } from "../env.ts";
import { errorSummary } from "../observability/log.ts";
import { billingConfigured, createPolarClient, guardPolarClient, isNotFound } from "./polar.ts";

/** Deletes and anonymizes the Polar customer of each deleted workspace, after
 * the deletion committed. Best effort: it never blocks or reverses a deletion,
 * a missing customer is the common case, and a failure logs only its class.
 * Paid workspaces cannot be deleted, so no live subscription is cancelled here. */
export async function forgetPolarCustomers(c: Context<AppEnv>, organizationIds: string[]) {
  if (!organizationIds.length || !billingConfigured(c.env)) return;
  const task = (async () => {
    try {
      // The per-call session check is left out: account deletion has just
      // removed the session, and the deletion this follows was itself
      // authorized. Recovery mode still stops every call.
      const env = { ...c.env, securityDispatch: undefined },
        client = (c.var.polar ?? createPolarClient)(env);
      if (!client) return;
      const polar = guardPolarClient(env, client);
      for (const id of organizationIds)
        try {
          await polar.deleteCustomer(id, { anonymize: true });
        } catch (error) {
          if (!isNotFound(error))
            c.var.log.error("billing.customer_erasure_failed", errorSummary(error));
        }
    } catch (error) {
      c.var.log.error("billing.customer_erasure_failed", errorSummary(error));
    }
  })();
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    await task; // No execution context in local tests.
  }
}
