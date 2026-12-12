import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/** Operator account suspensions and workspace sending stops (ADR 0154). Each row is
 * the state and the audit: `lifted_at` NULL means active. No foreign key, so the
 * record outlives the account or workspace it names. */
export const operatorRestriction = sqliteTable(
  "operator_restriction",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: ["account_suspension", "sending_stop"] }).notNull(),
    subjectId: text("subject_id").notNull(),
    reason: text("reason").notNull(),
    startedAt: integer("started_at").notNull(),
    liftedAt: integer("lifted_at"),
    liftReason: text("lift_reason"),
  },
  (t) => [
    uniqueIndex("operator_restriction_active")
      .on(t.kind, t.subjectId)
      .where(sql`${t.liftedAt} IS NULL`),
    index("operator_restriction_subject").on(t.subjectId, t.startedAt),
  ],
);
