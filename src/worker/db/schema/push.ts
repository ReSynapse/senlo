import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { user } from "./auth.ts";

/**
 * One browser or installed web app a person turned new-mail notifications on
 * for (ADR 0223). Owned by the account, not a workspace: which workspaces it
 * hears about is the person's current memberships, read at send time. The push
 * service chooses the endpoint; the two client keys only let the server encrypt
 * a payload for that browser.
 */
export const pushSubscription = sqliteTable(
  "push_subscription",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** Push service URL for this browser; a capability, never logged. */
    endpoint: text("endpoint").notNull().unique(),
    /** The browser's P-256 public key, base64url (RFC 8291). */
    p256dh: text("p256dh").notNull(),
    /** The browser's 16-byte authentication secret, base64url (RFC 8291). */
    auth: text("auth").notNull(),
    createdAt: integer("created_at").notNull(),
    /** Epoch ms of the last push the service accepted; NULL until the first. */
    lastSuccessAt: integer("last_success_at"),
  },
  (t) => [index("push_subscription_user").on(t.userId)],
);
