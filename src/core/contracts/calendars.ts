import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

/** The workspace's built-in calendar: events with no calendar belong to it (ADR 0237). */
export const DEFAULT_CALENDAR_ID = "default";
export const DEFAULT_CALENDAR_NAME = "Calendar";
/** Calendars a workspace may keep beside the default one. */
export const MAX_CALENDARS = 20;
/** Palette keys shared with categories; each maps to a pair of design tokens. */
export const CALENDAR_COLORS = ["violet", "blue", "sage", "amber", "rose"] as const;
export type CalendarColor = (typeof CALENDAR_COLORS)[number];
export const DEFAULT_CALENDAR_COLOR: CalendarColor = "violet";

const revision = z.number().int().min(0);
/** `default` or a calendar's id. */
export const calendarId = z.string().min(1).max(64);
const name = z.string().trim().min(1).max(60);
const color = z.enum(CALENDAR_COLORS);

export const calendarSchema = z.object({
  id: z.string(),
  name: z.string(),
  color,
  isDefault: z.boolean(),
  revision,
  /** This person chose not to show it; a personal choice, never shared. */
  hidden: z.boolean(),
});
export type Calendar = z.output<typeof calendarSchema>;

const params = z.object({ id: calendarId });
export const listCalendars = defineEndpoint({
  method: "GET",
  path: "/api/calendars",
  response: z.object({ calendars: z.array(calendarSchema), canManage: z.boolean() }),
});
/** Idempotent by the client's id: an exact retry returns the saved calendar. */
export const createCalendar = defineEndpoint({
  method: "POST",
  path: "/api/calendars",
  maxRequestBytes: 1024,
  body: z.object({ id: z.uuid(), name, color: color.default(DEFAULT_CALENDAR_COLOR) }),
  response: z.object({ calendar: calendarSchema }),
  status: 201,
});
export const updateCalendar = defineEndpoint({
  method: "PUT",
  path: "/api/calendars/:id",
  maxRequestBytes: 1024,
  params,
  body: z.object({ name, color, revision }),
  response: z.object({ calendar: calendarSchema }),
});
/** Removing a calendar keeps its events: they return to the default calendar. */
export const removeCalendar = defineEndpoint({
  method: "POST",
  path: "/api/calendars/:id/remove",
  maxRequestBytes: 1024,
  params,
  body: z.object({ revision }),
  response: z.object({ removed: z.literal(true), movedEvents: z.number().int().min(0) }),
});
export const setCalendarHidden = defineEndpoint({
  method: "PUT",
  path: "/api/calendars/:id/hidden",
  maxRequestBytes: 1024,
  params,
  body: z.object({ hidden: z.boolean() }),
  response: z.object({ hidden: z.boolean() }),
});

/** `.ics` import (ADR 0238). `review` returns the same counts without storing. */
const importCounts = z.object({
  /** Events the file holds that can be stored, counting edited occurrences. */
  events: z.number().int().min(0),
  /** Of those, how many are stored (or would be, on review). */
  imported: z.number().int().min(0),
  /** Already in senlo under the same UID; left untouched. */
  duplicates: z.number().int().min(0),
  skipped: z.array(z.object({ reason: z.string(), count: z.number().int().min(0) })).max(10),
  notes: z.array(z.object({ note: z.string(), count: z.number().int().min(0) })).max(10),
  first: z.string().nullable(),
  last: z.string().nullable(),
});
export type CalendarImportResult = z.output<typeof importCounts>;
export const importCalendar = defineEndpoint({
  method: "POST",
  path: "/api/calendars/:id/import",
  // The text limit is in characters; JSON escaping and UTF-8 can double it.
  maxRequestBytes: 5 * 1024 * 1024,
  params,
  body: z.object({
    ics: z
      .string()
      .min(1)
      .max(2 * 1024 * 1024),
    /** The viewer's zone, used for times the file gives without one. */
    zone: z.string().min(1).max(100),
    keepReminders: z.boolean().default(false),
    review: z.boolean().default(false),
  }),
  response: importCounts,
});
/** One calendar as `.ics` text. The path is a sensitive GET, like other exports. */
export const exportCalendar = defineEndpoint({
  method: "GET",
  path: "/api/calendars/:id/export",
  params,
  response: z.object({
    filename: z.string(),
    ics: z.string(),
    events: z.number().int().min(0),
    truncated: z.boolean(),
  }),
});

/** Subscription addresses (ADR 0238): one per person and calendar. The
 * address itself is returned only when it is created. */
export const calendarFeedSchema = z.object({ calendarId: z.string(), createdAt: z.number().int() });
export type CalendarFeed = z.output<typeof calendarFeedSchema>;
export const listCalendarFeeds = defineEndpoint({
  method: "GET",
  path: "/api/calendar-feeds",
  response: z.object({ feeds: z.array(calendarFeedSchema) }),
});
/** Creates the address, replacing an earlier one, which stops working. */
export const createCalendarFeed = defineEndpoint({
  method: "POST",
  path: "/api/calendar-feeds",
  maxRequestBytes: 1024,
  body: z.object({ calendarId }),
  response: calendarFeedSchema.extend({ url: z.url() }),
  status: 201,
});
export const removeCalendarFeed = defineEndpoint({
  method: "POST",
  path: "/api/calendar-feeds/remove",
  maxRequestBytes: 1024,
  body: z.object({ calendarId }),
  response: z.object({ removed: z.literal(true) }),
});
