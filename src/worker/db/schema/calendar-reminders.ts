import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { organization, user } from "./auth.ts";
import { calendarEvent } from "./mail.ts";

/**
 * One reminder offset of one event (ADR 0239). `fireAt` is the next instant it
 * is due, or null when nothing is pending; the minute sweep claims a due row by
 * clearing it, so each reminder fires once per start time.
 */
export const calendarEventReminder = sqliteTable(
  "calendar_event_reminder",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    eventId: text("event_id")
      .notNull()
      .references(() => calendarEvent.id, { onDelete: "cascade" }),
    /** Minutes before the start; see `REMINDER_OFFSETS`. */
    offsetMinutes: integer("offset_minutes").notNull(),
    fireAt: text("fire_at"),
    /** The event start the last firing covered: the same start never fires twice. */
    firedStart: text("fired_start"),
    firedAt: integer("fired_at"),
  },
  (t) => [
    uniqueIndex("calendar_event_reminder_offset").on(t.eventId, t.offsetMinutes),
    index("calendar_event_reminder_due")
      .on(t.fireAt)
      .where(sql`${t.fireAt} IS NOT NULL`),
    // The per-workspace daily bound counts recent firings.
    index("calendar_event_reminder_fired").on(t.organizationId, t.firedAt),
  ],
);

/** One person's reminder choices in one workspace; absent means the defaults. */
export const calendarReminderSetting = sqliteTable(
  "calendar_reminder_setting",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    inApp: integer("in_app", { mode: "boolean" }).notNull().default(true),
    /** Reminder mail to the person's account address. */
    byMail: integer("by_mail", { mode: "boolean" }).notNull().default(true),
    /** JSON array of offsets offered first for a new event. */
    defaultOffsets: text("default_offsets").notNull().default("[10]"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("calendar_reminder_setting_scope").on(t.organizationId, t.userId),
    index("calendar_reminder_setting_user").on(t.userId),
  ],
);
