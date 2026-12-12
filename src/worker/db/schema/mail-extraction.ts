import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { InvoiceEvidence } from "../../../core/contracts/mail-extraction.ts";
import type { MailNextStepsEvidence } from "../../../core/contracts/mail-next-steps.ts";
import type { MailDetailsEvidence } from "../../../core/contracts/mail-details.ts";
import { organization, user } from "./auth.ts";
import { mail } from "./mail.ts";

/** Private source-bound work. Manual interest never creates a forwarding journal entry. */
export const mailExtraction = sqliteTable(
  "mail_extraction",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    mailId: text("mail_id")
      .notNull()
      .references(() => mail.id, { onDelete: "cascade" }),
    contentSha256: text("content_sha256").notNull(),
    sourceSha256: text("source_sha256"),
    // A non-null key avoids SQLite UNIQUE's distinct-NULL semantics.
    sourceIdentity: text("source_identity").notNull(),
    schemaRevision: text("schema_revision").notNull(),
    adapterRevision: text("adapter_revision").notNull(),
    model: text("model").notNull(),
    referenceDate: text("reference_date").notNull(),
    sourceSubject: text("source_subject").notNull(),
    sourceBody: text("source_body").notNull(),
    sourceReceivedAt: text("source_received_at").notNull(),
    sourceComplete: integer("source_complete", { mode: "boolean" }).notNull().default(true),
    manualRequestedBy: text("manual_requested_by").references(() => user.id, {
      onDelete: "set null",
    }),
    manualUntil: integer("manual_until").notNull().default(0),
    state: text("state", { enum: ["pending", "processing", "ready", "unknown"] })
      .notNull()
      .default("pending"),
    revision: integer("revision").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: integer("next_attempt_at").notNull(),
    leaseUntil: integer("lease_until").notNull().default(0),
    attemptToken: text("attempt_token"),
    evidence: text("evidence", { mode: "json" }).$type<
      InvoiceEvidence | MailDetailsEvidence | MailNextStepsEvidence
    >(),
    reason: text("reason"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("mail_extraction_binding").on(
      t.organizationId,
      t.mailId,
      t.contentSha256,
      t.sourceIdentity,
      t.schemaRevision,
      t.adapterRevision,
      t.model,
      t.referenceDate,
    ),
    index("mail_extraction_due").on(t.state, t.nextAttemptAt, t.id),
    index("mail_extraction_org_due").on(t.organizationId, t.state, t.nextAttemptAt, t.id),
    index("mail_extraction_org_created").on(t.organizationId, t.createdAt),
  ],
);

/** Aggregate cost debt survives source/job deletion and profile changes. */
export const mailExtractionBudget = sqliteTable("mail_extraction_budget", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  tat: integer("tat").notNull().default(0),
  claimToken: text("claim_token"),
});
