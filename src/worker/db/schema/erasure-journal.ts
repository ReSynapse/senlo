import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** Erasure journal outbox (ADR 0157): identifier-only rows written inside the
 * batch that erases, copied to the `ERASURE_JOURNAL` bucket after commit and
 * then removed. No foreign key: a row names IDs whose rows it just deleted. */
export const erasureOutbox = sqliteTable(
  "erasure_outbox",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    userId: text("user_id"),
    organizationId: text("organization_id"),
    /** JSON array of the IDs the erasure names. */
    subjects: text("subjects").notNull(),
    committedAt: integer("committed_at").notNull(),
  },
  (table) => [index("erasure_outbox_committed").on(table.committedAt, table.id)],
);
