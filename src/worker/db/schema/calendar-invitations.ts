import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organization } from "./auth.ts";
import { calendarEvent, mail } from "./mail.ts";

const RESPONSES = ["needs-action", "accepted", "declined", "tentative"] as const;

/** A person invited to an event, and what they answered (ADR 0240). */
export const calendarEventAttendee = sqliteTable(
  "calendar_event_attendee",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    eventId: text("event_id")
      .notNull()
      .references(() => calendarEvent.id, { onDelete: "cascade" }),
    /** Lower-cased address. */
    email: text("email").notNull(),
    name: text("name").notNull().default(""),
    role: text("role", { enum: ["required", "optional"] })
      .notNull()
      .default("required"),
    status: text("status", { enum: RESPONSES }).notNull().default("needs-action"),
    respondedAt: integer("responded_at"),
  },
  (t) => [uniqueIndex("calendar_event_attendee_email").on(t.eventId, t.email)],
);

/**
 * The iCalendar identity of an event that came from, or went out as, an
 * invitation (ADR 0240, 0241): its UID and SEQUENCE, who organizes it and this
 * workspace's own answer. `eventId` is null for an invitation that was declined
 * without ever being added to the calendar; that row then follows its message.
 */
export const calendarEventMeeting = sqliteTable(
  "calendar_event_meeting",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    eventId: text("event_id").references(() => calendarEvent.id, { onDelete: "cascade" }),
    uid: text("uid").notNull(),
    sequence: integer("sequence").notNull().default(0),
    role: text("role", { enum: ["organizer", "attendee"] }).notNull(),
    organizerEmail: text("organizer_email").notNull().default(""),
    organizerName: text("organizer_name").notNull().default(""),
    /** This workspace's address in the meeting: the invited one, or the organizer's. */
    selfEmail: text("self_email").notNull().default(""),
    selfStatus: text("self_status", { enum: RESPONSES }).notNull().default("needs-action"),
    cancelled: integer("cancelled", { mode: "boolean" }).notNull().default(false),
    /** Attendee only: the round of the reply for the current answer. Each
     * change of answer takes a new round, so its reply gets its own request
     * IDs; a retry of the same answer keeps them. */
    replyRound: integer("reply_round").notNull().default(0),
    /** Organizer only: the sequence invitations were last sent at. */
    sentSequence: integer("sent_sequence"),
    /** Set only while the invitation is declined and has no event: the answer
     * goes when its message is deleted for good. */
    declinedMailId: text("declined_mail_id").references(() => mail.id, { onDelete: "cascade" }),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("calendar_event_meeting_uid").on(t.organizationId, t.uid),
    index("calendar_event_meeting_event").on(t.eventId),
  ],
);
