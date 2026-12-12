import { asc, isNotNull, lt } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { billingAccount, webhookEvent } from "../db/schema/index.ts";
import type { AppBindings } from "../env.ts";
import { errorSummary, type Logger } from "../observability/log.ts";
import { createPolarClient, guardPolarClient, productPlans, type PolarClient } from "./polar.ts";
import { upsertCustomerState } from "./state.ts";
import { assertLiveService } from "../recovery-mode.ts";

const WEBHOOK_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ACCOUNTS_PER_RUN = 200;

/**
 * Nightly: re-read every known Polar customer's state, so a missed or failed
 * webhook is corrected within a day, and prune old webhook records. Runs from
 * the Worker's `scheduled` handler (cron in cloudflare.config.ts).
 */
export async function reconcileBilling(
  db: Database,
  env: AppBindings,
  log: Logger,
  suppliedPolar?: PolarClient | null,
) {
  assertLiveService(env);
  const client = suppliedPolar === undefined ? createPolarClient(env) : suppliedPolar;
  const polar = client ? guardPolarClient(env, client) : null;
  await db
    .delete(webhookEvent)
    .where(lt(webhookEvent.receivedAt, new Date(Date.now() - WEBHOOK_RETENTION_MS)));
  assertLiveService(env);
  if (!polar) return { checked: 0, failed: 0 };
  const plans = productPlans(env);
  const accounts = await db
    .select({ organizationId: billingAccount.organizationId })
    .from(billingAccount)
    .where(isNotNull(billingAccount.polarCustomerId))
    // Stalest first, so with more than MAX_ACCOUNTS_PER_RUN accounts every
    // one is still reached over successive nights.
    .orderBy(asc(billingAccount.stateAt))
    .limit(MAX_ACCOUNTS_PER_RUN);
  let failed = 0;
  for (const { organizationId } of accounts) {
    try {
      // Stamp the read before it starts: a webhook applied while it is in
      // flight is newer than this snapshot and must win.
      const readAt = new Date();
      const state = await polar.getCustomerState(organizationId);
      assertLiveService(env);
      await upsertCustomerState(db, organizationId, state, plans, readAt);
    } catch (error) {
      failed += 1;
      // Polar SDK messages embed the response body; log only class and status.
      log.warn("billing.reconcile_failed", { organizationId, ...errorSummary(error) });
    }
  }
  assertLiveService(env);
  const summary = { checked: accounts.length, failed };
  // A run where most reads fail usually means a bad token or a Polar outage.
  if (failed > 0 && failed >= accounts.length / 2) log.error("billing.reconcile_degraded", summary);
  else log.info("billing.reconciled", summary);
  return summary;
}
