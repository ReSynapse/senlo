import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** Required-empty, transaction-local admission shared by account security and
 * import registration. A D1 batch inserts one nonce row whose computed verdict
 * aborts the whole batch unless it is 1, then deletes it. It holds no source or
 * owner payload and stays empty in every capture, archive and restore. */
export const batchGuard = sqliteTable(
  "batch_guard",
  { id: text("id").primaryKey(), verdict: integer("verdict").notNull() },
  (t) => [check("batch_guard_admitted", sql`${t.verdict}=1`)],
);
