import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organization } from "./auth.ts";

/** Workspace data keys for stored files (ADR 0151), wrapped by MAIL_OBJECT_KEY.
 * Deleting the workspace deletes its keys, which makes its stored files unreadable. */
export const workspaceObjectKey = sqliteTable(
  "workspace_object_key",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    wrappedKey: text("wrapped_key").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [uniqueIndex("workspace_object_key_version").on(table.organizationId, table.version)],
);
