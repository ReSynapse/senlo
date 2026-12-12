import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { user } from "./auth.ts";

/** Permanent platform-address retirement. Rows outlive the workspace and mailbox, so a
 * released address cannot be re-issued to another account. One address per account. */
export const publicAddressReservation = sqliteTable("public_address_reservation", {
  address: text("address").primaryKey(),
  // Account deletion keeps the address retired without retaining the account link.
  userId: text("user_id")
    .unique()
    .references(() => user.id, { onDelete: "set null" }),
  createdAt: integer("created_at").notNull(),
});

/** Per-account public send budget. Independent of workspace deletion or send journal pruning. */
export const publicSendUsage = sqliteTable(
  "public_send_usage",
  {
    attemptId: text("attempt_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("public_send_usage_user").on(t.userId, t.createdAt)],
);
