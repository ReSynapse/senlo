import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { organization, user } from "./auth.ts";

/**
 * A named, coloured calendar of a workspace (ADR 0237). Every workspace has a
 * default calendar that needs no row: an event with no `calendar_id` belongs
 * to it. A row with `is_default` only holds that calendar's chosen name and
 * colour; events never reference it.
 */
export const calendar = sqliteTable(
  "calendar",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** A palette key from `CALENDAR_COLORS`, never a CSS value. */
    color: text("color").notNull(),
    isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
    position: integer("position").notNull().default(0),
    revision: integer("revision").notNull().default(0),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("calendar_org").on(t.organizationId, t.position, t.id),
    uniqueIndex("calendar_org_default")
      .on(t.organizationId)
      .where(sql`${t.isDefault} = 1`),
  ],
);

/** A calendar one person hid in one workspace; absent means shown. The key is
 * a calendar id or `default`, so the default calendar needs no row to hide. */
export const calendarHidden = sqliteTable(
  "calendar_hidden",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    calendarKey: text("calendar_key").notNull(),
  },
  (t) => [
    uniqueIndex("calendar_hidden_choice").on(t.organizationId, t.userId, t.calendarKey),
    // Account deletion cascades here.
    index("calendar_hidden_user").on(t.userId),
  ],
);

/**
 * One person's secret read-only subscription address for one calendar
 * (ADR 0238). Only the SHA-256 of the token is stored; the address is shown
 * once. Removing or regenerating it replaces the row.
 */
export const calendarFeed = sqliteTable(
  "calendar_feed",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** A calendar id or `default`. */
    calendarKey: text("calendar_key").notNull(),
    tokenHash: text("token_hash").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("calendar_feed_token").on(t.tokenHash),
    uniqueIndex("calendar_feed_owner").on(t.organizationId, t.userId, t.calendarKey),
    index("calendar_feed_user").on(t.userId),
  ],
);
