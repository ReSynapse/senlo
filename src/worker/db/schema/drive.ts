import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { organization, user } from "./auth.ts";

/** Drive files and folders (docs/drive.md). A null owner is the shared
 * workspace space; otherwise only that member can see the item. `parentId`
 * names a folder in the same space and is checked in code, like mail replies,
 * so a restore can insert rows in any order. A trashed folder hides everything
 * beneath it without marking each descendant. */
export const driveItem = sqliteTable(
  "drive_item",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id").references(() => user.id, { onDelete: "cascade" }),
    parentId: text("parent_id"),
    kind: text("kind", { enum: ["folder", "file"] }).notNull(),
    name: text("name").notNull(),
    type: text("type").notNull().default(""),
    /** Files stay pending until their first version is stored. */
    state: text("state", { enum: ["pending", "ready"] }).notNull(),
    currentVersionId: text("current_version_id"),
    /** A retried create with the same request ID returns the same item. */
    requestId: text("request_id").notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    trashedAt: integer("trashed_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("drive_item_request").on(t.organizationId, t.requestId),
    index("drive_item_folder").on(t.organizationId, t.parentId, t.name),
    index("drive_item_trash").on(t.organizationId, t.trashedAt),
    // The nightly sweep looks across workspaces; both sets are usually tiny.
    index("drive_item_trashed")
      .on(t.trashedAt)
      .where(sql`${t.trashedAt} IS NOT NULL`),
    index("drive_item_pending")
      .on(t.createdAt)
      .where(sql`${t.state} = 'pending'`),
  ],
);

/** Stored contents of a file. Bytes live at `drive/<id>` under the workspace key.
 * The newest 10 ready versions and the current one are kept. */
export const driveVersion = sqliteTable(
  "drive_version",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    itemId: text("item_id")
      .notNull()
      .references(() => driveItem.id, { onDelete: "cascade" }),
    objectKey: text("object_key").notNull().unique(),
    size: integer("size").notNull(),
    sha256: text("sha256").notNull(),
    state: text("state", { enum: ["pending", "ready"] }).notNull(),
    /** A retried upload with the same request ID returns the same version. */
    requestId: text("request_id"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("drive_version_item").on(t.organizationId, t.itemId, t.createdAt),
    uniqueIndex("drive_version_request").on(t.organizationId, t.requestId),
    // Covers the storage-usage sum.
    index("drive_version_org_size").on(t.organizationId, t.size),
    index("drive_version_pending")
      .on(t.createdAt)
      .where(sql`${t.state} = 'pending'`),
  ],
);
