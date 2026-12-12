import {
  and,
  asc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNull,
  isNotNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import {
  eventPage,
  type CalendarEvent,
  type eventInput,
  type eventEditInput,
  type eventQuery,
  type eventScope,
} from "../core/contracts/mail.ts";
import {
  type EventSeries,
  MAX_SERIES_EXCEPTIONS,
  ruleFrom,
  ruleUntil,
  seriesEnd,
  seriesOccurrence,
  seriesOccurrences,
  shiftKeys,
  splitExceptions,
  wallShift,
} from "../core/icalendar/index.ts";
import type { Database } from "./db/client.ts";
import type { AppBindings } from "./env.ts";
import { erasureEntry, flushAfterCommit, journalInsert } from "./erasure-journal.ts";
import { calendarEvent, eventCreation } from "./db/schema/index.ts";
import { ownedMail } from "./mail-service.ts";
import { ERASED_CREATION_INPUT, erasedCreationInput } from "./event-creations.ts";
import { parseReminders, reminderStatements, remindersJson } from "./calendar-reminders.ts";
import { assertCalendar, calendarReference } from "./calendars.ts";
import { DEFAULT_CALENDAR_ID } from "../core/contracts/calendars.ts";
import { guestsJson, meetingJson, parseGuests, parseMeeting } from "./calendar-guests.ts";
import type { EventGuest, EventMeeting } from "../core/contracts/calendar-guests.ts";

/** Event columns plus its reminder offsets (ADR 0239), read in the same statement. */
const eventColumns = {
  ...getTableColumns(calendarEvent),
  reminders: sql<string>`${sql.raw(remindersJson())}`.as("reminders"),
  // Guests and meeting state (ADR 0240), read in the same statement.
  guests: sql<string>`${sql.raw(guestsJson())}`.as("guests"),
  meeting: sql<string | null>`${sql.raw(meetingJson())}`.as("meeting"),
};
type EventRow = typeof calendarEvent.$inferSelect & {
  reminders: number[];
  guests?: EventGuest[];
  meeting?: EventMeeting | null;
};
const withReminders = (
  row: typeof calendarEvent.$inferSelect & {
    reminders?: unknown;
    guests?: unknown;
    meeting?: unknown;
  },
): EventRow => ({
  ...row,
  reminders: Array.isArray(row.reminders)
    ? (row.reminders as number[])
    : parseReminders(row.reminders),
  guests: Array.isArray(row.guests) ? (row.guests as EventGuest[]) : parseGuests(row.guests),
  meeting:
    row.meeting && typeof row.meeting === "object"
      ? (row.meeting as EventMeeting)
      : parseMeeting(row.meeting),
});
type Scope = z.infer<typeof eventScope>;
type ErasureEnv = Pick<AppBindings, "BETTER_AUTH_SECRET" | "DB" | "ERASURE_JOURNAL">;

/** A workspace holds at most this many repeating events (ADR 0236). */
export const MAX_REPEATING_EVENTS = 1000;
const notFound = () => new HTTPException(404, { message: "Event not found." });
const changed = () =>
  new HTTPException(409, {
    message: "This event changed. Reopen it to review the latest version before saving.",
  });

/** One occurrence of a repeating event is addressed as `<event id>~<occurrence key>`. */
export function splitEventId(id: string) {
  const at = id.lastIndexOf("~");
  return at < 0 ? { id, key: null } : { id: id.slice(0, at), key: id.slice(at + 1) };
}
const occurrenceId = (id: string, key: string) => `${id}~${key}`;

function seriesOf(row: EventRow): EventSeries | null {
  return row.recurrenceRule
    ? {
        start: row.start,
        end: row.end,
        timezone: row.timezone,
        rule: row.recurrenceRule,
        exdates: row.recurrenceExdates,
      }
    : null;
}

/** The API shape of a stored event: a single event, a series (its first
 * occurrence) or an edited occurrence. */
export function toEvent(row: EventRow): CalendarEvent {
  return {
    id: row.id,
    revision: row.revision,
    title: row.title,
    start: row.start,
    end: row.end,
    timezone: row.timezone,
    location: row.location,
    attendees: row.attendees,
    sourceMailId: row.sourceMailId,
    isDemo: row.isDemo,
    recurrence: row.recurrenceRule,
    seriesId: row.recurrenceRule ? row.id : row.seriesId,
    occurrence: row.recurrenceId,
    reminders: row.reminders,
    calendarId: row.calendarId ?? DEFAULT_CALENDAR_ID,
    guests: row.guests ?? [],
    meeting: row.meeting ?? null,
  };
}
function toOccurrence(row: EventRow, occurrence: { key: string; start: string; end: string }) {
  return {
    ...toEvent(row),
    id: occurrenceId(row.id, occurrence.key),
    start: occurrence.start,
    end: occurrence.end,
    occurrence: occurrence.key,
  };
}

export async function ownedEvent(db: Database, orgId: string, id: string) {
  const [event] = await db
    .select(eventColumns)
    .from(calendarEvent)
    .where(and(eq(calendarEvent.id, id), eq(calendarEvent.organizationId, orgId)))
    .limit(1);
  if (!event) throw notFound();
  return withReminders(event);
}

/** Reads an event by its id or one occurrence by its occurrence id. */
export async function readEvent(db: Database, orgId: string, id: string): Promise<CalendarEvent> {
  const target = splitEventId(id);
  const row = await ownedEvent(db, orgId, target.id);
  if (target.key === null) return toEvent(row);
  const series = seriesOf(row);
  const occurrence = series ? seriesOccurrence(series, target.key) : null;
  if (!occurrence) throw notFound();
  return toOccurrence(row, occurrence);
}

/** Half-open overlap windows, shared by the interface and agent clients.
 * Repeating events are expanded into their occurrences inside the window. */
export async function searchEvents(db: Database, orgId: string, query: z.infer<typeof eventQuery>) {
  const shared: SQL[] = [eq(calendarEvent.organizationId, orgId)];
  if (query.sourceMailId) {
    await ownedMail(db, orgId, query.sourceMailId);
    shared.push(eq(calendarEvent.sourceMailId, query.sourceMailId));
  }
  if (query.q) {
    const pattern = `%${query.q.replace(/[\\%_]/g, "\\$&")}%`;
    shared.push(
      or(
        ...[calendarEvent.title, calendarEvent.location, calendarEvent.attendees].map(
          (field) => sql`${field} LIKE ${pattern} ESCAPE '\\'`,
        ),
      )!,
    );
  }
  if (query.calendarId)
    shared.push(
      query.calendarId === DEFAULT_CALENDAR_ID
        ? isNull(calendarEvent.calendarId)
        : eq(calendarEvent.calendarId, query.calendarId),
    );
  const cursor = query.cursor ? await readEvent(db, orgId, query.cursor) : null;
  const single = [...shared, isNull(calendarEvent.recurrenceRule)];
  // Legacy events may omit fractional seconds; compare instants rather than text.
  const starts = sql<number>`julianday(${calendarEvent.start})`;
  if (query.start) single.push(sql`julianday(${calendarEvent.end}) > julianday(${query.start})`);
  if (query.end) single.push(sql`${starts} < julianday(${query.end})`);
  if (cursor) {
    const position = sql<number>`julianday(${cursor.start})`;
    single.push(
      or(gt(starts, position), and(eq(starts, position), gt(calendarEvent.id, cursor.id)))!,
    );
  }
  const repeating = [...shared, isNotNull(calendarEvent.recurrenceRule)];
  if (query.end) repeating.push(sql`${starts} < julianday(${query.end})`);
  if (query.start)
    repeating.push(
      or(
        isNull(calendarEvent.seriesUntil),
        sql`julianday(${calendarEvent.seriesUntil}) > julianday(${query.start})`,
      )!,
    );
  const [rows, masters] = await Promise.all([
    db
      .select(eventColumns)
      .from(calendarEvent)
      .where(and(...single))
      .orderBy(asc(starts), asc(calendarEvent.id))
      .limit(51),
    db
      .select(eventColumns)
      .from(calendarEvent)
      .where(and(...repeating))
      .orderBy(asc(starts), asc(calendarEvent.id))
      .limit(MAX_REPEATING_EVENTS),
  ]);
  const from = query.start ? Date.parse(query.start) : null;
  const until = query.end ? Date.parse(query.end) : undefined;
  const position = cursor ? Date.parse(cursor.start) : null;
  const events: CalendarEvent[] = rows.map((row) => toEvent(withReminders(row)));
  for (const found of masters) {
    const master = withReminders(found);
    const series = seriesOf(master)!;
    const length = Date.parse(master.end) - Date.parse(master.start);
    // An occurrence overlaps the window when it ends after `from`; allow for a
    // clock change stretching it by an hour or two.
    const after = Math.max(
      from === null ? Number.NEGATIVE_INFINITY : from - length - 2 * 3_600_000,
      position ?? Number.NEGATIVE_INFINITY,
    );
    const { occurrences } = seriesOccurrences(series, {
      after: Number.isFinite(after) ? after : undefined,
      before: until,
      limit: 52,
    });
    for (const occurrence of occurrences) {
      const event = toOccurrence(master, occurrence);
      const start = Date.parse(event.start);
      if (from !== null && Date.parse(event.end) <= from) continue;
      if (position !== null && (start < position || (start === position && event.id <= cursor!.id)))
        continue;
      events.push(event);
    }
  }
  events.sort(
    (a, b) => Date.parse(a.start) - Date.parse(b.start) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return eventPage.parse({
    events: events.slice(0, 50),
    nextCursor: events.length > 50 ? events[49]!.id : null,
  });
}

function seriesColumns(
  input: { start: string; end: string; timezone: string },
  rule: string | null,
) {
  return {
    recurrenceRule: rule,
    seriesUntil: rule ? seriesEnd({ ...input, rule }) : null,
  };
}

export async function assertRoomForSeries(db: Database, orgId: string) {
  const [{ count } = { count: 0 }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(calendarEvent)
    .where(and(eq(calendarEvent.organizationId, orgId), isNotNull(calendarEvent.recurrenceRule)));
  if (count >= MAX_REPEATING_EVENTS)
    throw new HTTPException(409, {
      message: "This workspace has too many repeating events. Remove one before adding another.",
    });
}

export async function addEvent(db: Database, orgId: string, body: z.infer<typeof eventInput>) {
  if (body.sourceMailId) await ownedMail(db, orgId, body.sourceMailId);
  const { recurrence, reminders = [], calendarId, ...fields } = body;
  if (recurrence) await assertRoomForSeries(db, orgId);
  await assertCalendar(db, orgId, calendarId);
  const id = crypto.randomUUID();
  const [[event]] = await db.batch([
    db
      .insert(calendarEvent)
      .values({
        ...fields,
        ...seriesColumns(fields, recurrence ?? null),
        calendarId: calendarReference(orgId, calendarId),
        id,
        organizationId: orgId,
      })
      .returning(),
    ...reminderStatements(
      db,
      { organizationId: orgId, eventId: id, event: fields, offsets: reminders },
      sql`1`,
    ),
  ]);
  return toEvent({ ...event!, reminders });
}

/** The stored fields of an edit, without its revision and scope. */
function editedFields(input: z.infer<typeof eventEditInput>) {
  return {
    title: input.title,
    start: input.start,
    end: input.end,
    timezone: input.timezone,
    location: input.location,
    attendees: input.attendees,
    sourceMailId: input.sourceMailId,
  };
}
/** The calendar column of an edit: unchanged when the request names none. */
function movedCalendar(orgId: string, input: z.infer<typeof eventEditInput>) {
  return input.calendarId === undefined
    ? {}
    : { calendarId: calendarReference(orgId, input.calendarId) };
}

/** True while the series is still at the revision the request read. Statements
 * that depend on a series change run before it in the same batch under this
 * guard and the series update runs last, so a stale request changes nothing. */
const seriesAt = (orgId: string, id: string, revision: number) =>
  sql`EXISTS (SELECT 1 FROM calendar_event WHERE id=${id} AND organization_id=${orgId} AND revision=${revision})`;

export async function editEvent(
  db: Database,
  orgId: string,
  id: string,
  input: z.infer<typeof eventEditInput>,
): Promise<CalendarEvent> {
  const target = splitEventId(id);
  const row = await ownedEvent(db, orgId, target.id);
  if (input.sourceMailId) await ownedMail(db, orgId, input.sourceMailId);
  await assertCalendar(db, orgId, input.calendarId);
  const series = seriesOf(row);
  if (target.key !== null) {
    const occurrence = series ? seriesOccurrence(series, target.key) : null;
    if (!series || !occurrence) throw notFound();
    const scope: Scope = input.scope ?? "this";
    const first = seriesOccurrences(series, { limit: 1, includeRemoved: true }).occurrences[0];
    if (scope === "this") return editOccurrence(db, orgId, row, occurrence, input);
    if (scope === "following" && first?.key !== occurrence.key)
      return splitSeries(db, orgId, row, series, occurrence, input);
    // The whole series: move its first occurrence by as much as this one moved.
    const start =
      input.timezone === row.timezone
        ? shiftInstant(
            row.start,
            wallShift(occurrence.start, input.start, row.timezone),
            row.timezone,
          )
        : new Date(
            Date.parse(row.start) + Date.parse(input.start) - Date.parse(occurrence.start),
          ).toISOString();
    return editSeries(db, orgId, row, {
      ...input,
      start,
      end: new Date(
        Date.parse(start) + Date.parse(input.end) - Date.parse(input.start),
      ).toISOString(),
    });
  }
  if (series) return editSeries(db, orgId, row, input);
  // A single event, or an edited occurrence: it may start repeating only when
  // it does not already belong to a series.
  const recurrence = row.seriesId ? null : (input.recurrence ?? null);
  if (recurrence) await assertRoomForSeries(db, orgId);
  const fields = editedFields(input);
  const reminders = input.reminders ?? row.reminders;
  // Reminder rows change only with the event: both test the revision this edit
  // read, and the reminder statements run before the edit advances it.
  const results = await db.batch([
    ...reminderStatements(
      db,
      { organizationId: orgId, eventId: row.id, event: fields, offsets: reminders },
      seriesAt(orgId, row.id, input.revision),
    ),
    db
      .update(calendarEvent)
      .set({
        ...fields,
        ...seriesColumns(fields, recurrence),
        ...movedCalendar(orgId, input),
        revision: input.revision + 1,
      })
      .where(
        and(
          eq(calendarEvent.id, row.id),
          eq(calendarEvent.organizationId, orgId),
          eq(calendarEvent.revision, input.revision),
        ),
      )
      .returning(),
  ] as never);
  const [event] = (results as unknown[]).at(-1) as (typeof calendarEvent.$inferSelect)[];
  if (!event) throw changed();
  return toEvent({ ...event, reminders });
}

/** `instant` moved by wall-clock milliseconds in a zone. */
function shiftInstant(instant: string, wallMs: number, timezone: string) {
  const exact = Date.parse(instant) + wallMs;
  // Correct for a clock change between the two moments.
  const drift = wallShift(instant, new Date(exact).toISOString(), timezone) - wallMs;
  return new Date(exact - drift).toISOString();
}

/** Replaces one occurrence with its own event and removes it from the series. */
async function editOccurrence(
  db: Database,
  orgId: string,
  master: EventRow,
  occurrence: { key: string },
  input: z.infer<typeof eventEditInput>,
) {
  const exdates = [...splitExceptions(master.recurrenceExdates), occurrence.key];
  if (exdates.length > MAX_SERIES_EXCEPTIONS)
    throw new HTTPException(409, {
      message:
        "This repeating event has too many changed occurrences. Change the whole series instead.",
    });
  const override = crypto.randomUUID();
  const fields = editedFields(input);
  const current = seriesAt(orgId, master.id, input.revision);
  const results = await db.batch([
    db.insert(calendarEvent).values({
      ...fields,
      id: override,
      organizationId: orgId,
      isDemo: master.isDemo,
      seriesId: master.id,
      recurrenceId: occurrence.key,
      // One occurrence can move to another calendar; otherwise it stays with its series.
      calendarId:
        input.calendarId === undefined
          ? master.calendarId
          : calendarReference(orgId, input.calendarId),
    }),
    db
      .delete(calendarEvent)
      .where(
        and(
          eq(calendarEvent.id, override),
          eq(calendarEvent.organizationId, orgId),
          sql`NOT ${current}`,
        ),
      ),
    // The edited occurrence carries the reminders the request names, or the series'.
    ...reminderStatements(
      db,
      {
        organizationId: orgId,
        eventId: override,
        event: fields,
        offsets: input.reminders ?? master.reminders,
      },
      sql`EXISTS (SELECT 1 FROM calendar_event WHERE id=${override})`,
    ),
    db
      .update(calendarEvent)
      .set({ recurrenceExdates: exdates.join(","), revision: input.revision + 1 })
      .where(
        and(
          eq(calendarEvent.id, master.id),
          eq(calendarEvent.organizationId, orgId),
          eq(calendarEvent.revision, input.revision),
        ),
      )
      .returning({ id: calendarEvent.id }),
  ] as never);
  if (!((results as unknown[]).at(-1) as { id: string }[]).length) throw changed();
  return toEvent(await ownedEvent(db, orgId, override));
}

/** Applies an edit to the whole series. Removed and edited occurrences follow
 * a move of the series; a changed rule or zone drops removals and turns edited
 * occurrences into single events, so nothing a person changed is lost. */
async function editSeries(
  db: Database,
  orgId: string,
  master: EventRow,
  input: z.infer<typeof eventEditInput>,
) {
  const fields = editedFields(input);
  const reminders = input.reminders ?? master.reminders;
  const rule = input.recurrence === undefined ? master.recurrenceRule : input.recurrence;
  const sameShape = rule === master.recurrenceRule && fields.timezone === master.timezone;
  const moved = sameShape ? wallShift(master.start, fields.start, master.timezone) : 0;
  const exdates = sameShape ? shiftKeys(splitExceptions(master.recurrenceExdates), moved) : [];
  const current = seriesAt(orgId, master.id, input.revision);
  const overrides =
    sameShape && moved
      ? await db
          .select({ id: calendarEvent.id, key: calendarEvent.recurrenceId })
          .from(calendarEvent)
          .where(
            and(eq(calendarEvent.organizationId, orgId), eq(calendarEvent.seriesId, master.id)),
          )
          .limit(MAX_SERIES_EXCEPTIONS)
      : [];
  const results = await db.batch([
    db
      .update(calendarEvent)
      .set({ seriesId: null, recurrenceId: null })
      .where(
        and(
          eq(calendarEvent.organizationId, orgId),
          eq(calendarEvent.seriesId, master.id),
          // Only a changed rule or zone detaches edited occurrences.
          sameShape ? sql`0` : current,
        ),
      ),
    ...overrides.flatMap((override) => {
      const [key] = override.key ? shiftKeys([override.key], moved) : [];
      return key
        ? [
            db
              .update(calendarEvent)
              .set({ recurrenceId: key })
              .where(
                and(
                  eq(calendarEvent.id, override.id),
                  eq(calendarEvent.organizationId, orgId),
                  current,
                ),
              ),
          ]
        : [];
    }),
    ...reminderStatements(
      db,
      { organizationId: orgId, eventId: master.id, event: fields, offsets: reminders },
      current,
    ),
    // Moving a whole series takes the occurrences edited out of it along.
    ...(input.calendarId === undefined
      ? []
      : [
          db
            .update(calendarEvent)
            .set(movedCalendar(orgId, input))
            .where(
              and(
                eq(calendarEvent.organizationId, orgId),
                eq(calendarEvent.seriesId, master.id),
                current,
              ),
            ),
        ]),
    db
      .update(calendarEvent)
      .set({
        ...fields,
        ...seriesColumns(fields, rule),
        ...movedCalendar(orgId, input),
        recurrenceExdates: exdates.join(","),
        revision: input.revision + 1,
      })
      .where(
        and(
          eq(calendarEvent.id, master.id),
          eq(calendarEvent.organizationId, orgId),
          eq(calendarEvent.revision, input.revision),
        ),
      )
      .returning(),
  ]);
  const [updated] = (results as unknown[]).at(-1) as (typeof calendarEvent.$inferSelect)[];
  if (!updated) throw changed();
  return toEvent({ ...updated, reminders });
}

/** Ends the series before one occurrence and starts a new one from it. */
async function splitSeries(
  db: Database,
  orgId: string,
  master: EventRow,
  series: EventSeries,
  occurrence: { key: string; start: string },
  input: z.infer<typeof eventEditInput>,
) {
  const at = Date.parse(occurrence.start);
  const fields = editedFields(input);
  const untouched = input.recurrence === undefined || input.recurrence === master.recurrenceRule;
  const rule = untouched ? ruleFrom(series, at) : (input.recurrence ?? null);
  const sameShape = untouched && fields.timezone === master.timezone;
  const moved = sameShape ? wallShift(occurrence.start, fields.start, master.timezone) : 0;
  const all = splitExceptions(master.recurrenceExdates);
  const earlier = all.filter((key) => key < occurrence.key);
  const later = sameShape
    ? shiftKeys(
        all.filter((key) => key >= occurrence.key),
        moved,
      )
    : [];
  const head = ruleUntil(series.rule, at);
  const current = seriesAt(orgId, master.id, input.revision);
  const successor = crypto.randomUUID();
  const overrides = await db
    .select({ id: calendarEvent.id, key: calendarEvent.recurrenceId })
    .from(calendarEvent)
    .where(
      and(
        eq(calendarEvent.organizationId, orgId),
        eq(calendarEvent.seriesId, master.id),
        gte(calendarEvent.recurrenceId, occurrence.key),
      ),
    )
    .limit(MAX_SERIES_EXCEPTIONS);
  const results = await db.batch([
    db.insert(calendarEvent).values({
      ...fields,
      ...seriesColumns(fields, rule),
      recurrenceExdates: rule ? later.join(",") : "",
      id: successor,
      organizationId: orgId,
      isDemo: master.isDemo,
      calendarId:
        input.calendarId === undefined
          ? master.calendarId
          : calendarReference(orgId, input.calendarId),
    }),
    db
      .delete(calendarEvent)
      .where(
        and(
          eq(calendarEvent.id, successor),
          eq(calendarEvent.organizationId, orgId),
          sql`NOT ${current}`,
        ),
      ),
    ...reminderStatements(
      db,
      {
        organizationId: orgId,
        eventId: successor,
        event: fields,
        offsets: input.reminders ?? master.reminders,
      },
      sql`EXISTS (SELECT 1 FROM calendar_event WHERE id=${successor})`,
    ),
    ...overrides.map((override) => {
      const [key] = sameShape && override.key ? shiftKeys([override.key], moved) : [];
      return db
        .update(calendarEvent)
        .set(
          key && rule
            ? { seriesId: successor, recurrenceId: key }
            : { seriesId: null, recurrenceId: null },
        )
        .where(
          and(eq(calendarEvent.id, override.id), eq(calendarEvent.organizationId, orgId), current),
        );
    }),
    db
      .update(calendarEvent)
      .set({
        ...seriesColumns(master, head),
        recurrenceExdates: earlier.join(","),
        revision: input.revision + 1,
      })
      .where(
        and(
          eq(calendarEvent.id, master.id),
          eq(calendarEvent.organizationId, orgId),
          eq(calendarEvent.revision, input.revision),
        ),
      )
      .returning({ id: calendarEvent.id }),
  ] as never);
  if (!((results as unknown[]).at(-1) as { id: string }[]).length) throw changed();
  return toEvent(await ownedEvent(db, orgId, successor));
}

/** Removes an event, one occurrence, an occurrence and those after it, or a
 * whole series. Removing events deletes the copy of their content in their
 * creation receipts, which keep only a keyed digest (ADR 0202), and is
 * journalled (ADR 0217): a restore must not bring them back. Removing one
 * occurrence is journalled with its key; ending a series early ("this and
 * following") journals the edited occurrences it deletes, not the new end. */
export async function removeEvent(
  db: Database,
  orgId: string,
  id: string,
  env?: ErasureEnv,
  scope?: Scope,
) {
  const target = splitEventId(id);
  const row = await ownedEvent(db, orgId, target.id);
  const series = seriesOf(row);
  if (target.key !== null) {
    const occurrence = series ? seriesOccurrence(series, target.key) : null;
    if (!series || !occurrence) throw notFound();
    const first = seriesOccurrences(series, { limit: 1, includeRemoved: true }).occurrences[0];
    const chosen: Scope = scope ?? "this";
    if (chosen === "this") {
      const exdates = [...splitExceptions(row.recurrenceExdates), occurrence.key];
      if (exdates.length > MAX_SERIES_EXCEPTIONS)
        throw new HTTPException(409, {
          message:
            "This repeating event has too many removed occurrences. Remove the series instead.",
        });
      // Journalled like a whole removal: a restore must not show it again.
      const journal = erasureEntry("event_occurrence_removed", {
        organizationId: orgId,
        subjects: [row.id, occurrence.key],
      });
      const [, updated] = await db.batch([
        journalInsert(db, journal, seriesAt(orgId, row.id, row.revision)),
        db
          .update(calendarEvent)
          .set({ recurrenceExdates: exdates.join(","), revision: row.revision + 1 })
          .where(
            and(
              eq(calendarEvent.id, row.id),
              eq(calendarEvent.organizationId, orgId),
              eq(calendarEvent.revision, row.revision),
            ),
          )
          .returning({ id: calendarEvent.id }),
      ]);
      if (!updated.length) throw changed();
      if (env?.DB)
        await flushAfterCommit({ DB: env.DB, ERASURE_JOURNAL: env.ERASURE_JOURNAL }, [journal]);
      return;
    }
    if (chosen === "following" && first?.key !== occurrence.key) {
      const later = await db
        .select({ id: calendarEvent.id })
        .from(calendarEvent)
        .where(
          and(
            eq(calendarEvent.organizationId, orgId),
            eq(calendarEvent.seriesId, row.id),
            gte(calendarEvent.recurrenceId, occurrence.key),
          ),
        )
        .limit(MAX_SERIES_EXCEPTIONS);
      const head = ruleUntil(series.rule, Date.parse(occurrence.start));
      const next = row.revision + 1;
      const [updated] = await db.batch([
        db
          .update(calendarEvent)
          .set({
            ...seriesColumns(row, head),
            recurrenceExdates: splitExceptions(row.recurrenceExdates)
              .filter((key) => key < occurrence.key)
              .join(","),
            revision: next,
          })
          .where(
            and(
              eq(calendarEvent.id, row.id),
              eq(calendarEvent.organizationId, orgId),
              eq(calendarEvent.revision, row.revision),
            ),
          )
          .returning({ id: calendarEvent.id }),
      ]);
      if (!updated.length) throw changed();
      if (later.length)
        await deleteEvents(
          db,
          orgId,
          later.map((event) => event.id),
          env,
        );
      return;
    }
  }
  const overrides = series
    ? await db
        .select({ id: calendarEvent.id })
        .from(calendarEvent)
        .where(and(eq(calendarEvent.organizationId, orgId), eq(calendarEvent.seriesId, row.id)))
        .limit(MAX_SERIES_EXCEPTIONS)
    : [];
  const deleted = await deleteEvents(
    db,
    orgId,
    [row.id, ...overrides.map((event) => event.id)],
    env,
  );
  if (!deleted.includes(row.id)) throw notFound();
}

/** Deletes whole events with their creation receipts' content and journals it. */
async function deleteEvents(db: Database, orgId: string, ids: string[], env?: ErasureEnv) {
  const creations = await db
    .select({ id: eventCreation.id, input: eventCreation.input })
    .from(eventCreation)
    .where(
      and(
        eq(eventCreation.organizationId, orgId),
        inArray(eventCreation.eventId, ids.slice(0, 90)),
      ),
    );
  const erased = await Promise.all(
    creations
      .filter((row) => !row.input.startsWith(ERASED_CREATION_INPUT))
      .map(async (row) => ({
        ...row,
        digest: await erasedCreationInput(env?.BETTER_AUTH_SECRET, row.id, row.input),
      })),
  );
  const deleted: string[] = [];
  const journals = [];
  // D1 binds at most 100 values per statement.
  for (let at = 0; at < ids.length; at += 80) {
    const chunk = ids.slice(at, at + 80);
    const journal = erasureEntry("event_deleted", { organizationId: orgId, subjects: chunk });
    const [, rows] = await db.batch([
      journalInsert(
        db,
        journal,
        sql`EXISTS (SELECT 1 FROM calendar_event WHERE ${inArray(calendarEvent.id, chunk)} AND organization_id=${orgId})`,
      ),
      db
        .delete(calendarEvent)
        .where(and(inArray(calendarEvent.id, chunk), eq(calendarEvent.organizationId, orgId)))
        .returning({ id: calendarEvent.id }),
      ...(at === 0
        ? erased.map((row) =>
            db
              .update(eventCreation)
              .set({ input: row.digest })
              .where(
                and(
                  eq(eventCreation.id, row.id),
                  eq(eventCreation.organizationId, orgId),
                  eq(eventCreation.input, row.input),
                ),
              ),
          )
        : []),
    ]);
    deleted.push(...rows.map((event) => event.id));
    if (rows.length) journals.push(journal);
  }
  if (env?.DB && journals.length)
    await flushAfterCommit({ DB: env.DB, ERASURE_JOURNAL: env.ERASURE_JOURNAL }, journals);
  return deleted;
}
