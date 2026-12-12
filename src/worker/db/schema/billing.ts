import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { organization } from "./auth.ts";

/**
 * The entitlement source for each organization: what Polar last said about it.
 * Written only from verified webhooks and from reads of Polar's API
 * (sync after checkout, nightly reconciliation), never from a redirect.
 */
export const billingAccount = sqliteTable("billing_account", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  plan: text("plan").notNull().default("free"),
  /** Polar subscription status, e.g. active, trialing, past_due; null on free. */
  status: text("status"),
  polarCustomerId: text("polar_customer_id"),
  polarSubscriptionId: text("polar_subscription_id"),
  currentPeriodEnd: integer("current_period_end", { mode: "timestamp_ms" }),
  cancelAtPeriodEnd: integer("cancel_at_period_end", { mode: "boolean" }).notNull().default(false),
  /** When Polar produced the state this row reflects; older states are ignored. */
  stateAt: integer("state_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/** Processed webhook deliveries, so a redelivered event is applied once. */
export const webhookEvent = sqliteTable("webhook_event", {
  /** `<provider>:<webhook-id header>` */
  id: text("id").primaryKey(),
  type: text("type").notNull(),
  receivedAt: integer("received_at", { mode: "timestamp_ms" }).notNull(),
});
