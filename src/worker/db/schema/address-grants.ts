import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { organization, user } from "./auth.ts";
import { domain } from "./domains.ts";
import { mailbox } from "./mail.ts";

/**
 * An address on a workspace's verified domain given to one person (ADR 0190).
 * The granting workspace owns the domain; accepting creates the mailbox in the
 * person's own workspace, so its mail is private to them. Receiving, sending,
 * forwarding and sign-in by address honour only `active` grants whose domain is
 * still active and claimed by the granting workspace.
 */
export const addressGrant = sqliteTable(
  "address_grant",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    domainId: text("domain_id")
      .notNull()
      .references(() => domain.id, { onDelete: "cascade" }),
    address: text("address").notNull(),
    name: text("name").notNull(),
    /** Lower-cased email the invitation goes to; only that verified account may accept. */
    email: text("email").notNull(),
    state: text("state", { enum: ["pending", "active", "declined", "revoked", "expired"] })
      .notNull()
      .default("pending"),
    inviterId: text("inviter_id").references(() => user.id, { onDelete: "set null" }),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    mailboxId: text("mailbox_id").references(() => mailbox.id, { onDelete: "set null" }),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    decidedAt: integer("decided_at"),
  },
  (t) => [
    index("address_grant_org").on(t.organizationId, t.createdAt),
    index("address_grant_mailbox").on(t.mailboxId),
    index("address_grant_email").on(t.email, t.state),
    // A pending address is held for its invitee; accepted addresses are held by the mailbox.
    uniqueIndex("address_grant_pending_address")
      .on(t.address)
      .where(sql`${t.state} = 'pending'`),
  ],
);
