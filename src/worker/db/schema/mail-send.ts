import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";
import { organization, user } from "./auth.ts";
import { mail, mailbox } from "./mail.ts";
import type { SendSnapshot } from "../../../core/contracts/mail-send-types.ts";
export const mailSendAttempt = sqliteTable(
  "mail_send_attempt",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    mailId: text("mail_id").references(() => mail.id, { onDelete: "set null" }),
    mailboxId: text("mailbox_id").references(() => mailbox.id, { onDelete: "set null" }),
    origin: text("origin", { enum: ["live", "legacy", "restored"] }).notNull(),
    state: text("state", {
      enum: ["sending", "unknown", "accepted", "not_accepted", "conflict"],
    }).notNull(),
    revision: integer("revision").notNull().default(0),
    attemptToken: text("attempt_token"),
    leaseUntil: integer("lease_until").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    startedAt: integer("started_at"),
    updatedAt: integer("updated_at").notNull(),
    initiatedBy: text("initiated_by").references(() => user.id, { onDelete: "set null" }),
    reason: text("reason"),
    providerMessageId: text("provider_message_id"),
    rfcMessageId: text("rfc_message_id"),
    acceptanceSource: text("acceptance_source", { enum: ["provider", "operator"] }),
    reviewOutcome: text("review_outcome", { enum: ["accepted", "not_accepted"] }),
    reviewedBy: text("reviewed_by").references(() => user.id, { onDelete: "set null" }),
    reviewedAt: integer("reviewed_at"),
    snapshot: text("snapshot", { mode: "json" }).$type<SendSnapshot>().notNull(),
  },
  (t) => [
    index("send_attempt_due").on(t.state, t.leaseUntil),
    index("send_attempt_mail").on(t.organizationId, t.mailId, t.id),
  ],
);
