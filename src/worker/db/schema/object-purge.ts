import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** Stored-file keys retired from D1 and waiting for delayed deletion (ADR 0157).
 * `retired_at` is the last time D1 referenced the key. The nightly purge deletes
 * the bytes 31 days later, after Time Travel can no longer restore a reference.
 * No foreign key: the row outlives the workspace and holds only the key. */
export const objectPurge = sqliteTable(
  "object_purge",
  {
    objectKey: text("object_key").primaryKey(),
    retiredAt: integer("retired_at").notNull(),
  },
  (table) => [index("object_purge_due").on(table.retiredAt, table.objectKey)],
);
