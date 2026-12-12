import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organization, user } from "./auth.ts";
import { category, mail, mailbox } from "./mail.ts";
import type { MailFilterConditions } from "../../../core/contracts/mail-filters.ts";

/**
 * An automation: a workspace rule that acts on new incoming mail (ADR 0233,
 * 0251). Conditions are literal text; actions are columns so a deleted
 * category only clears its own action. `position` is the saved order; arrival
 * reads enabled rows once. `archive` is retired (always false since 0097) and
 * waits for a contract migration.
 */
export const mailFilter = sqliteTable(
  "mail_filter",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Null applies to every mailbox of the workspace. */
    mailboxId: text("mailbox_id").references(() => mailbox.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull(),
    position: integer("position").notNull(),
    revision: integer("revision").notNull().default(0),
    conditions: text("conditions", { mode: "json" }).$type<MailFilterConditions>().notNull(),
    categoryId: text("category_id").references(() => category.id, { onDelete: "set null" }),
    archive: integer("archive", { mode: "boolean" }).notNull().default(false),
    star: integer("star", { mode: "boolean" }).notNull().default(false),
    markRead: integer("mark_read", { mode: "boolean" }).notNull().default(false),
    trash: integer("trash", { mode: "boolean" }).notNull().default(false),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at").notNull(),
    /** Call an endpoint: the HTTPS address. Content (P3); never logged. */
    endpointUrl: text("endpoint_url"),
    /** The signing secret, sealed with the `MAIL_OBJECT_KEY` ring and bound to
     * the workspace, automation and `endpoint_secret_generation`. */
    endpointSecret: text("endpoint_secret"),
    endpointSecretGeneration: integer("endpoint_secret_generation").notNull().default(0),
  },
  (t) => [
    index("mail_filter_org").on(t.organizationId, t.position, t.id),
    index("mail_filter_category").on(t.categoryId),
    // Mailbox deletion cascades here.
    index("mail_filter_mailbox").on(t.mailboxId),
  ],
);

/**
 * One "call an endpoint" delivery: one automation for one message (ADR 0251).
 * Its ID is the delivery ID the receiver sees on every attempt. Rows hold no
 * content; `endpoint_digest` is a SHA-256 of the address the call was queued
 * for, so a changed address cancels it instead of sending old mail elsewhere.
 */
export const automationCall = sqliteTable(
  "automation_call",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    filterId: text("filter_id")
      .notNull()
      .references(() => mailFilter.id, { onDelete: "cascade" }),
    mailId: text("mail_id")
      .notNull()
      .references(() => mail.id, { onDelete: "cascade" }),
    endpointDigest: text("endpoint_digest").notNull(),
    state: text("state", {
      enum: ["pending", "sending", "delivered", "failed", "cancelled"],
    }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: integer("next_attempt_at").notNull(),
    leaseUntil: integer("lease_until").notNull().default(0),
    responseStatus: integer("response_status"),
    error: text("error", {
      enum: [
        "timeout",
        "network",
        "redirect",
        "status",
        "unsafe_address",
        "secret_unavailable",
        "automation_changed",
        "message_gone",
        "restored",
      ],
    }),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("automation_call_once").on(t.filterId, t.mailId),
    index("automation_call_due").on(t.state, t.nextAttemptAt),
    index("automation_call_recent").on(t.filterId, t.createdAt),
    // Mail deletion cascades here.
    index("automation_call_mail").on(t.mailId),
    index("automation_call_org").on(t.organizationId),
  ],
);
