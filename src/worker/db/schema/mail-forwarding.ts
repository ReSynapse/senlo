import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organization } from "./auth.ts";
import { category, mail, mailbox } from "./mail.ts";
import type { ForwardConditions } from "../../../core/contracts/mail-forwarding.ts";
import type { InvoiceCondition } from "../../../core/contracts/mail-extraction.ts";

const org = () =>
  text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
export const forwardDestination = sqliteTable(
  "forward_destination",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    address: text("address").notNull(),
    state: text("state", { enum: ["pending", "verified", "disabled"] })
      .notNull()
      .default("pending"),
    revision: integer("revision").notNull().default(0),
    tokenHash: text("token_hash"),
    expiresAt: integer("expires_at").notNull(),
    sentAt: integer("sent_at").notNull(),
    verifiedAt: integer("verified_at"),
    verificationError: text("verification_error", { enum: ["delivery_failed"] }),
    /** Send times (ms) of confirmation emails within the last day, newest last.
     * Bounds per-address and per-workspace confirmation volume. */
    challengeSends: text("challenge_sends", { mode: "json" })
      .$type<number[]>()
      .notNull()
      .default([]),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("forward_destination_address").on(t.organizationId, t.address),
    uniqueIndex("forward_destination_token").on(t.tokenHash),
    index("forward_destination_org").on(t.organizationId, t.id),
  ],
);
export const forwardRule = sqliteTable(
  "forward_rule",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    destinationId: text("destination_id")
      .notNull()
      .references(() => forwardDestination.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull(),
    revision: integer("revision").notNull().default(0),
    conditions: text("conditions", { mode: "json" }).$type<ForwardConditions>().notNull(),
    // Category deletion is refused while a rule references it; cascade only
    // follows workspace deletion so a rule never widens to every message.
    categoryId: text("category_id").references(() => category.id, { onDelete: "cascade" }),
    invoiceCondition: text("invoice_condition", { mode: "json" }).$type<InvoiceCondition>(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("forward_rule_org").on(t.organizationId, t.id),
    index("forward_rule_mailbox").on(t.mailboxId, t.enabled),
    index("forward_rule_category").on(t.categoryId),
  ],
);
export const forwardDelivery = sqliteTable(
  "forward_delivery",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    mailId: text("mail_id").references(() => mail.id, { onDelete: "set null" }),
    mailboxId: text("mailbox_id").references(() => mailbox.id, { onDelete: "set null" }),
    destinationId: text("destination_id").references(() => forwardDestination.id, {
      onDelete: "set null",
    }),
    destinationRevision: integer("destination_revision").notNull(),
    addressSnapshot: text("address_snapshot").notNull(),
    envelopeFrom: text("envelope_from").notNull(),
    matchingRules: text("matching_rules", { mode: "json" })
      .$type<
        {
          id: string;
          revision: number;
          extractionId?: string;
          extractionRevision?: number;
          detailsExtractionId?: string;
          detailsExtractionRevision?: number;
        }[]
      >()
      .notNull(),
    state: text("state", {
      enum: [
        "classifying",
        "held",
        "pending",
        "processing",
        "retry",
        "sent",
        "failed",
        "unknown",
        "cancelled",
        "suppressed",
      ],
    })
      .notNull()
      .default("pending"),
    phase: text("phase", { enum: ["idle", "preparing", "sending"] })
      .notNull()
      .default("idle"),
    revision: integer("revision").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    classificationAttempts: integer("classification_attempts").notNull().default(0),
    nextAttemptAt: integer("next_attempt_at").notNull(),
    leaseUntil: integer("lease_until").notNull().default(0),
    attemptToken: text("attempt_token"),
    providerMessageId: text("provider_message_id"),
    reason: text("reason"),
    // A manual quarantine permanently fences this automatic delivery, including
    // an in-flight definitive refusal that returns after Not spam is chosen.
    spamBlocked: integer("spam_blocked", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("forward_delivery_once").on(t.mailId, t.destinationId),
    index("forward_delivery_due").on(t.state, t.nextAttemptAt),
    index("forward_delivery_org").on(t.organizationId, t.id),
    // Per-message lookups scoped to the workspace (inbound fences, deletion).
    index("forward_delivery_org_mail").on(t.organizationId, t.mailId),
  ],
);
