import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organization, user } from "./auth.ts";

/** AI chat token use per member per UTC day (docs/ai-chat.md). Counts only:
 * prompts, replies and attached mail are never stored. A request reserves its
 * estimate here before the provider call and settles to the actual count. */
export const chatUsage = sqliteTable(
  "chat_usage",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** UTC date, `YYYY-MM-DD`. */
    day: text("day").notNull(),
    tokens: integer("tokens").notNull().default(0),
    requests: integer("requests").notNull().default(0),
  },
  (t) => [uniqueIndex("chat_usage_day").on(t.organizationId, t.day, t.userId)],
);
