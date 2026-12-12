import { and, asc, eq, getTableColumns, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import {
  exportEvents,
  planCalendarImport,
  type ExportedEvent,
  type ImportedEvent,
} from "../core/calendar-transfer.ts";
import * as c from "../core/contracts/calendars.ts";
import { IcsError, seriesEnd, serializeCalendar } from "../core/icalendar/index.ts";
import type { Database } from "./db/client.ts";
import { calendarEvent } from "./db/schema/index.ts";
import { MAX_REPEATING_EVENTS } from "./calendar-service.ts";
import { assertCalendar, listCalendars } from "./calendars.ts";
import { parseReminders, reminderStatements, remindersJson } from "./calendar-reminders.ts";

/** Most events one export or subscription feed holds. */
export const MAX_EXPORT_EVENTS = 5000;
// D1 binds at most 100 values per statement.
const CHUNK = 90;
/** Statements per batch; a series and its edited occurrences never split. */
const BATCH = 40;

const unreadable = () =>
  new HTTPException(422, { message: "This file is not a calendar ReSynapse Mail can read." });

/**
 * Imports `.ics` text into one calendar (ADR 0238). An event whose UID the
 * workspace already holds is left untouched, so importing a file twice adds
 * nothing. Each event is written by a statement that rechecks membership and
 * the UID itself; a series and the occurrences edited out of it are written in
 * one batch. Nothing is sent; reminders are kept only when asked, and never
 * for times already past.
 */
export async function importCalendar(
  d1: D1Database,
  db: Database,
  orgId: string,
  userId: string,
  calendarId: string,
  input: z.output<typeof c.importCalendar.body>,
): Promise<c.CalendarImportResult> {
  await assertCalendar(db, orgId, calendarId);
  let plan;
  try {
    plan = planCalendarImport(input.ics, input.zone);
  } catch (error) {
    if (error instanceof IcsError) throw unreadable();
    throw error;
  }
  const uids = plan.events.map((event) => event.uid);
  const known = new Set<string>();
  for (let at = 0; at < uids.length; at += CHUNK) {
    const rows = await db
      .select({ uid: calendarEvent.icalUid })
      .from(calendarEvent)
      .where(
        and(
          eq(calendarEvent.organizationId, orgId),
          inArray(calendarEvent.icalUid, uids.slice(at, at + CHUNK)),
        ),
      );
    for (const row of rows) if (row.uid) known.add(row.uid);
  }
  const fresh = plan.events.filter((event) => !known.has(event.uid));
  const size = (event: ImportedEvent) => 1 + event.occurrences.length;
  const total = plan.events.reduce((sum, event) => sum + size(event), 0),
    duplicates = total - fresh.reduce((sum, event) => sum + size(event), 0);
  const counts = (imported: number): c.CalendarImportResult => ({
    events: total,
    imported,
    duplicates,
    skipped: plan.skipped,
    notes: plan.notes,
    first: plan.first,
    last: plan.last,
  });
  const repeating = fresh.filter((event) => event.recurrence).length;
  if (repeating) {
    const [{ count } = { count: 0 }] = await db
      .select({ count: sql<number>`count(*)` })
      .from(calendarEvent)
      .where(and(eq(calendarEvent.organizationId, orgId), isNotNull(calendarEvent.recurrenceRule)));
    if (count + repeating > MAX_REPEATING_EVENTS)
      throw new HTTPException(409, {
        message: `This file has ${repeating} repeating events and the workspace can hold ${MAX_REPEATING_EVENTS - count} more. Remove some from the file or the calendar.`,
      });
  }
  if (input.review || !fresh.length) return counts(input.review ? total - duplicates : 0);

  const member = "EXISTS(SELECT 1 FROM member m WHERE m.organization_id=? AND m.user_id=?)";
  // Null or the built-in calendar matches no row: the event joins the default calendar.
  const reference =
    "(SELECT k.id FROM calendar k WHERE k.id=? AND k.organization_id=? AND k.is_default=0)";
  const ids = new Map<string, string>();
  let batch: D1PreparedStatement[] = [];
  let reminders: ReturnType<typeof reminderStatements> = [];
  // Events first, then their reminders: reminder rows only join an event this
  // request's own id created.
  const flush = async () => {
    if (batch.length) await d1.batch(batch);
    if (reminders.length) await db.batch(reminders as never);
    batch = [];
    reminders = [];
  };
  for (const event of fresh) {
    const id = crypto.randomUUID();
    ids.set(id, event.uid);
    let rule = event.recurrence,
      until: string | null = null;
    try {
      until = rule ? seriesEnd({ ...event, rule }) : null;
    } catch {
      rule = null;
    }
    const statements = [
      d1
        .prepare(
          `INSERT INTO calendar_event(id,organization_id,title,starts_at,ends_at,timezone,location,attendees,recurrence_rule,recurrence_exdates,series_until,calendar_id,ical_uid)
            SELECT ?,?,?,?,?,?,?,?,?,?,?,${reference},?
            WHERE ${member} AND NOT EXISTS(SELECT 1 FROM calendar_event WHERE organization_id=? AND ical_uid=?)`,
        )
        .bind(
          id,
          orgId,
          event.title,
          event.start,
          event.end,
          event.timezone,
          event.location,
          event.attendees,
          rule,
          rule ? event.removed.join(",") : "",
          until,
          calendarId,
          orgId,
          event.uid,
          orgId,
          userId,
          orgId,
          event.uid,
        ),
      ...(rule ? event.occurrences : []).map((occurrence) =>
        d1
          .prepare(
            `INSERT INTO calendar_event(id,organization_id,title,starts_at,ends_at,timezone,location,attendees,series_id,recurrence_id,calendar_id)
              SELECT ?,?,?,?,?,?,?,?,?,?,${reference}
              WHERE EXISTS(SELECT 1 FROM calendar_event WHERE id=? AND organization_id=?)`,
          )
          .bind(
            crypto.randomUUID(),
            orgId,
            occurrence.title,
            occurrence.start,
            occurrence.end,
            occurrence.timezone,
            occurrence.location,
            occurrence.attendees,
            id,
            occurrence.key,
            calendarId,
            orgId,
            id,
            orgId,
          ),
      ),
    ];
    if (batch.length && batch.length + statements.length > BATCH) await flush();
    batch.push(...statements);
    if (input.keepReminders && event.reminders.length)
      reminders.push(
        ...reminderStatements(
          db,
          { organizationId: orgId, eventId: id, event, offsets: event.reminders },
          sql`EXISTS (SELECT 1 FROM calendar_event WHERE id=${id} AND organization_id=${orgId})`,
        ),
      );
  }
  await flush();
  // Count what this request's own ids stored; a concurrent import of the same
  // file wins some UIDs and those are not counted twice.
  let imported = 0;
  const made = [...ids.keys()];
  const sizes = new Map(fresh.map((event) => [event.uid, event]));
  for (let at = 0; at < made.length; at += CHUNK) {
    const rows = await db
      .select({ id: calendarEvent.id, rule: calendarEvent.recurrenceRule })
      .from(calendarEvent)
      .where(
        and(
          eq(calendarEvent.organizationId, orgId),
          inArray(calendarEvent.id, made.slice(at, at + CHUNK)),
        ),
      );
    for (const row of rows) {
      const event = sizes.get(ids.get(row.id)!)!;
      imported += 1 + (row.rule ? event.occurrences.length : 0);
    }
  }
  return counts(imported);
}

/** One calendar's stored events, oldest first, optionally from a start instant. */
export async function calendarRows(
  db: Database,
  orgId: string,
  calendarId: string,
  options: { from?: string; limit?: number } = {},
) {
  const limit = options.limit ?? MAX_EXPORT_EVENTS;
  const starts = sql<number>`julianday(${calendarEvent.start})`;
  const rows = await db
    .select({
      ...getTableColumns(calendarEvent),
      reminders: sql<string>`${sql.raw(remindersJson())}`.as("reminders"),
    })
    .from(calendarEvent)
    .where(
      and(
        eq(calendarEvent.organizationId, orgId),
        eq(calendarEvent.isDemo, false),
        calendarId === c.DEFAULT_CALENDAR_ID
          ? isNull(calendarEvent.calendarId)
          : eq(calendarEvent.calendarId, calendarId),
        // A series stays while it may still occur; single events by their end.
        options.from
          ? sql`((${calendarEvent.recurrenceRule} IS NOT NULL AND (${calendarEvent.seriesUntil} IS NULL OR julianday(${calendarEvent.seriesUntil}) > julianday(${options.from})))
              OR (${calendarEvent.recurrenceRule} IS NULL AND julianday(${calendarEvent.end}) > julianday(${options.from})))`
          : undefined,
      ),
    )
    .orderBy(asc(starts), asc(calendarEvent.id))
    .limit(limit + 1);
  const events: ExportedEvent[] = rows.slice(0, limit).map((row) => ({
    id: row.id,
    uid: row.icalUid,
    title: row.title,
    start: row.start,
    end: row.end,
    timezone: row.timezone,
    location: row.location,
    recurrence: row.recurrenceRule,
    removed: row.recurrenceExdates,
    seriesId: row.seriesId,
    occurrence: row.recurrenceId,
    reminders: parseReminders(row.reminders),
  }));
  return { events, truncated: rows.length > limit };
}

/** The `.ics` text of a calendar's events. */
export function calendarIcs(name: string, events: readonly ExportedEvent[], domain: string) {
  return serializeCalendar({ method: "PUBLISH", name, events: exportEvents(events, domain) });
}

const fileName = (name: string) =>
  `${
    name
      .normalize("NFKD")
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "calendar"
  }.ics`;

export async function exportCalendar(
  db: Database,
  orgId: string,
  userId: string,
  calendarId: string,
  domain: string,
) {
  const calendar = (await listCalendars(db, orgId, userId)).find((item) => item.id === calendarId);
  if (!calendar) throw new HTTPException(404, { message: "Calendar not found." });
  const { events, truncated } = await calendarRows(db, orgId, calendarId);
  return {
    filename: fileName(calendar.name),
    ics: calendarIcs(calendar.name, events, domain),
    events: events.length,
    truncated,
  };
}
