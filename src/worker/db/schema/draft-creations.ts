import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organization, user } from "./auth.ts";

/** A human create/cancel fence. Target deletion must never authorize recreation. */
export const draftCreation = sqliteTable(
  "mail_draft_creation",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    requestId: text("request_id").notNull(),
    // No mail/mailbox FK: a deleted target keeps its request retired.
    mailId: text("mail_id"),
    state: text("state", { enum: ["created", "cancelled"] }).notNull(),
    // A comparison fingerprint, never original message text. Cleared on deletion.
    inputHash: text("input_hash"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("mail_draft_creation_request").on(t.userId, t.organizationId, t.requestId),
    uniqueIndex("mail_draft_creation_target").on(t.mailId),
  ],
);
