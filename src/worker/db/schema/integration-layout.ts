import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organization, user } from "./auth.ts";

/** Personal presentation only; never a connector grant or workspace policy. */
export const integrationLayout = sqliteTable(
  "integration_layout",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    preferences: text("preferences").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("integration_layout_scope").on(table.organizationId, table.userId),
    index("integration_layout_user").on(table.userId),
    check("integration_layout_revision", sql`${table.revision} BETWEEN 1 AND 2147483647`),
    check("integration_layout_json", sql`json_valid(${table.preferences})`),
  ],
);
