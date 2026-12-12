import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { user } from "./auth.ts";

/** Which published terms version each account accepted, and when (ADR 0153).
 * One row per accepted version; a terms change asks for a new row. */
export const termsAcceptance = sqliteTable(
  "terms_acceptance",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    acceptedAt: integer("accepted_at").notNull(),
  },
  (t) => [uniqueIndex("terms_acceptance_user_version").on(t.userId, t.version)],
);
