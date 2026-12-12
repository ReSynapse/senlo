import { index, integer, uniqueIndex, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { organization, user } from "./auth.ts";

/** Immutable retry identity; target IDs survive message/mailbox deletion. */
export const agentDraftOperation = sqliteTable(
  "agent_draft_operation",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    clientKey: text("client_key").notNull(),
    requestId: text("request_id").notNull(),
    kind: text("kind", { enum: ["create", "edit"] }).notNull(),
    intent: text("intent").notNull(),
    mailId: text("mail_id").notNull(),
    appliedRevision: integer("applied_revision").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("agent_draft_operation_mail").on(t.organizationId, t.mailId, t.id),
    uniqueIndex("agent_draft_operation_request").on(
      t.userId,
      t.organizationId,
      t.clientKey,
      t.requestId,
    ),
  ],
);
