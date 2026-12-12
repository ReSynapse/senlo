import { eq, sql } from "drizzle-orm";
import { planIdSchema, type PlanId } from "../../core/contracts/billing.ts";
import type { Database } from "../db/client.ts";
import { billingAccount } from "../db/schema/index.ts";

/** The parts of Polar's customer state this app stores (API 2026-10). */
export interface CustomerStateLike {
  id: string;
  external_id?: string | null;
  active_subscriptions: {
    id: string;
    status: string;
    product_id: string;
    current_period_end: string;
    cancel_at_period_end: boolean;
  }[];
}

/**
 * Builds the upsert for an organization's billing row from a customer state.
 * The write only lands if `stateAt` is not older than what is stored, so a
 * delayed or redelivered webhook cannot undo a newer state. Returned unrun so
 * the webhook handler can batch it with its idempotency record.
 */
export function upsertCustomerState(
  db: Database,
  organizationId: string,
  state: CustomerStateLike,
  plans: Map<string, string>,
  stateAt: Date,
) {
  const subscription = state.active_subscriptions.find((sub) => plans.has(sub.product_id));
  const parsedPlan = planIdSchema.safeParse(
    subscription ? plans.get(subscription.product_id) : "free",
  );
  const plan: PlanId = parsedPlan.success ? parsedPlan.data : "free";
  const values = {
    plan,
    status: subscription?.status ?? null,
    polarCustomerId: state.id,
    polarSubscriptionId: subscription?.id ?? null,
    currentPeriodEnd: subscription ? new Date(subscription.current_period_end) : null,
    cancelAtPeriodEnd: subscription?.cancel_at_period_end ?? false,
    stateAt,
    updatedAt: new Date(),
  };
  return db
    .insert(billingAccount)
    .values({ organizationId, ...values })
    .onConflictDoUpdate({
      target: billingAccount.organizationId,
      set: values,
      setWhere: sql`excluded.state_at >= ${billingAccount.stateAt}`,
    });
}

export interface Entitlement {
  plan: PlanId;
  row: typeof billingAccount.$inferSelect | undefined;
}

/** What the organization may do now. No row means Free. */
export async function getEntitlement(db: Database, organizationId: string): Promise<Entitlement> {
  const [row] = await db
    .select()
    .from(billingAccount)
    .where(eq(billingAccount.organizationId, organizationId))
    .limit(1);
  const plan = planIdSchema.safeParse(row?.plan).success ? (row!.plan as PlanId) : "free";
  return { plan, row };
}
