import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { organization } from "./auth.ts";
export const domain = sqliteTable(
  "mail_domain",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    token: text("verification_token").notNull(),
    state: text("state").notNull().default("pending"),
    zoneId: text("zone_id"),
    nameservers: text("nameservers").notNull().default("[]"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [uniqueIndex("domain_org_name").on(t.organizationId, t.name)],
);
export const domainClaim = sqliteTable("domain_claim", {
  name: text("name").primaryKey(),
  domainId: text("domain_id")
    .notNull()
    .references(() => domain.id, { onDelete: "cascade" }),
});
export const domainOrder = sqliteTable(
  "domain_order",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    domainId: text("domain_id")
      .notNull()
      .references(() => domain.id, { onDelete: "cascade" }),
    amount: integer("amount").notNull(),
    renewalAmount: integer("renewal_amount").notNull(),
    currency: text("currency").notNull().default("usd"),
    state: text("state").notNull().default("awaiting_payment"),
    checkoutId: text("checkout_id"),
    polarOrderId: text("polar_order_id").unique(),
    contact: text("registrant_contact").notNull(),
    createdAt: text("created_at").notNull(),
    // Operator-facing cause of refund_required; never customer data or provider payloads.
    reviewReason: text("review_reason"),
  },
  (t) => [
    index("order_org").on(t.organizationId),
    uniqueIndex("order_domain_open")
      .on(t.domainId)
      .where(sql`${t.state} IN ('awaiting_payment', 'paid', 'registering')`),
  ],
);

export const domainPurchaseLock = sqliteTable("domain_purchase_lock", {
  name: text("name").primaryKey(),
  orderId: text("order_id")
    .notNull()
    .references(() => domainOrder.id, { onDelete: "cascade" }),
});
