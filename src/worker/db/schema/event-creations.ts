import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organization, user } from "./auth.ts";

/** Immutable create identity. Target/source deletion cannot authorize recreation. */
export const eventCreation = sqliteTable(
  "calendar_event_creation",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // No foreign key: history must survive deletion of its accepted event.
    eventId: text("event_id"),
    state: text("state", { enum: ["created", "cancelled"] }).notNull(),
    // Canonical normalized JSON retains the source ID even after source deletion.
    input: text("input").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("calendar_creation_event").on(t.eventId),
    index("calendar_creation_owner").on(t.organizationId, t.userId, t.id),
  ],
);
