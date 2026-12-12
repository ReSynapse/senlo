import { and, eq, notInArray, sql, type SQL } from "drizzle-orm";
import { normalizeReminders, reminderInstant, reminderLabel } from "../core/calendar-reminders.ts";
import type { ReminderSettings, UpcomingReminder } from "../core/contracts/calendar-reminders.ts";
import type { Database } from "./db/client.ts";
import { calendarEventReminder } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { createEmailSender, type EmailSender } from "./email/index.ts";
import * as templates from "./email/templates.ts";
import { logOutboundFailure, outboundDeadline, OUTBOUND_TIMEOUT_MS } from "./outbound.ts";
import { createLogger, type Logger } from "./observability/log.ts";
import { unrestrictedSql } from "./operator-restrictions.ts";
import { notifyEventReminder } from "./push.ts";
import { type EventSeries, seriesOccurrences } from "../core/icalendar/index.ts";

/**
 * Event reminders (ADR 0239). Each event keeps one row per offset with the next
 * instant it is due. The minute sweep claims a due row by replacing that instant
 * (compare-and-set), so a reminder is sent at most once per start time even
 * when two sweeps overlap, and emails each member who wants reminder mail. A
 * repeating event is planned one occurrence at a time: claiming a reminder
 * plans the next occurrence's, and the sweep plans any that have none. The
 * open app shows the same reminders itself from `upcomingReminders`.
 */

/** A reminder this late is dropped: the moment has passed (restores, outages). */
export const REMINDER_GRACE_MS = 15 * 60_000;
/** Reminders sent per workspace in a rolling day; later ones are claimed unsent. */
export const REMINDER_DAILY_LIMIT = 200;
/** People emailed for one reminder. */
export const REMINDER_RECIPIENT_LIMIT = 20;
const SWEEP_LIMIT = 25;
const quiet = createLogger({}, { sink: () => {} });

type Timed = { start: string; end: string; timezone: string };
const iso = (ms: number) => new Date(ms).toISOString();

/** The due instant for a new or moved event, or null once it has passed. */
export function pendingFireAt(event: Timed, offset: number, now: number) {
  const due = reminderInstant(event, offset);
  return due > now ? iso(due) : null;
}

/**
 * Statements that make an event's reminder rows match `offsets` for its times.
 * `guard` must hold for anything to change, so callers can tie the rows to the
 * same compare-and-set as the event edit inside one batch. An offset that
 * already fired for this exact start stays fired.
 */
export function reminderStatements(
  db: Database,
  input: { organizationId: string; eventId: string; event: Timed; offsets: readonly number[] },
  guard: SQL,
  now = Date.now(),
) {
  const offsets = normalizeReminders(input.offsets),
    table = calendarEventReminder;
  return [
    db
      .delete(table)
      .where(
        and(
          eq(table.eventId, input.eventId),
          eq(table.organizationId, input.organizationId),
          offsets.length ? notInArray(table.offsetMinutes, offsets) : undefined,
          guard,
        ),
      ),
    ...offsets.map((offset) =>
      db
        .insert(table)
        .select(
          sql`SELECT ${crypto.randomUUID()},${input.organizationId},${input.eventId},${offset},${pendingFireAt(input.event, offset, now)},NULL,NULL WHERE ${guard}`,
        )
        .onConflictDoUpdate({
          target: [table.eventId, table.offsetMinutes],
          set: {
            fireAt: sql`CASE WHEN ${table.firedStart}=${input.event.start} THEN NULL ELSE excluded.fire_at END`,
          },
        }),
    ),
  ];
}

/** The reminders of each event as a JSON array, for event selects. */
export const remindersJson = (event = "calendar_event") =>
  `(SELECT json_group_array(offset_minutes) FROM (SELECT offset_minutes FROM calendar_event_reminder r WHERE r.event_id=${event}.id ORDER BY offset_minutes))`;
export function parseReminders(value: unknown) {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? normalizeReminders(parsed.filter((item) => typeof item === "number"))
      : [];
  } catch {
    return [];
  }
}

const DEFAULT_SETTINGS: ReminderSettings = { inApp: true, email: true, defaultReminders: [10] };

export async function readReminderSettings(
  db: D1Database,
  organizationId: string,
  userId: string,
): Promise<ReminderSettings> {
  const row = await db
    .prepare(
      "SELECT in_app,by_mail,default_offsets FROM calendar_reminder_setting WHERE organization_id=? AND user_id=?",
    )
    .bind(organizationId, userId)
    .first<{ in_app: number; by_mail: number; default_offsets: string }>();
  if (!row) return DEFAULT_SETTINGS;
  return {
    inApp: Boolean(row.in_app),
    email: Boolean(row.by_mail),
    defaultReminders: parseReminders(row.default_offsets),
  };
}

/** Saves only while the person is still a member of the workspace. */
export async function saveReminderSettings(
  db: D1Database,
  organizationId: string,
  userId: string,
  settings: ReminderSettings,
  now = Date.now(),
) {
  await db
    .prepare(
      "INSERT INTO calendar_reminder_setting(id,organization_id,user_id,in_app,by_mail,default_offsets,updated_at) SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM member WHERE organization_id=? AND user_id=?) ON CONFLICT(organization_id,user_id) DO UPDATE SET in_app=excluded.in_app,by_mail=excluded.by_mail,default_offsets=excluded.default_offsets,updated_at=excluded.updated_at",
    )
    .bind(
      crypto.randomUUID(),
      organizationId,
      userId,
      settings.inApp ? 1 : 0,
      settings.email ? 1 : 0,
      JSON.stringify(normalizeReminders(settings.defaultReminders)),
      now,
      organizationId,
      userId,
    )
    .run();
  return readReminderSettings(db, organizationId, userId);
}

/** Occurrences considered when looking for a series' next reminder. */
const SERIES_LOOKAHEAD = 8;
const DAY_MS = 24 * 60 * 60_000;
const seriesOf = (row: DueRow): EventSeries | null =>
  row.recurrence_rule
    ? {
        start: row.starts_at,
        end: row.ends_at,
        timezone: row.timezone,
        rule: row.recurrence_rule,
        exdates: row.recurrence_exdates ?? "",
      }
    : null;

/**
 * The occurrence a due instant belongs to: the event itself, or for a repeating
 * event the occurrence whose reminder falls on exactly that instant. Null when
 * that occurrence was removed or moved since the reminder was planned.
 */
function occurrenceDue(row: DueRow, offset: number, dueMs: number): Timed | null {
  const series = seriesOf(row);
  if (!series) return { start: row.starts_at, end: row.ends_at, timezone: row.timezone };
  try {
    const { occurrences } = seriesOccurrences(series, {
      after: dueMs - 2 * DAY_MS,
      before: dueMs + 3 * DAY_MS,
      limit: 16,
    });
    for (const occurrence of occurrences) {
      const timed = { start: occurrence.start, end: occurrence.end, timezone: row.timezone };
      if (reminderInstant(timed, offset) === dueMs) return timed;
    }
  } catch {
    // A rule the library no longer accepts plans nothing.
  }
  return null;
}

/**
 * The next instant a repeating event's reminder is due after `now`, skipping
 * the occurrence it last fired for. Looks at the next few occurrences only; the
 * sweep plans again after each firing, so the look-ahead stays bounded.
 */
export function nextSeriesFire(
  series: EventSeries,
  offset: number,
  now: number,
  firedStart: string | null,
) {
  try {
    const { occurrences } = seriesOccurrences(series, {
      after: now - 2 * DAY_MS,
      limit: SERIES_LOOKAHEAD,
    });
    for (const occurrence of occurrences) {
      if (firedStart && Date.parse(occurrence.start) <= Date.parse(firedStart)) continue;
      const due = reminderInstant({ ...occurrence, timezone: series.timezone }, offset);
      if (due > now) return iso(due);
    }
  } catch {
    // Unreadable rule: nothing to plan.
  }
  return null;
}

interface DueRow {
  id: string;
  organization_id: string;
  event_id: string;
  offset_minutes: number;
  fire_at: string;
  title: string;
  starts_at: string;
  ends_at: string;
  timezone: string;
  location: string;
  recurrence_rule: string | null;
  recurrence_exdates: string | null;
  fired_start: string | null;
}
const EVENT_COLUMNS =
  "r.id,r.organization_id,r.event_id,r.offset_minutes,r.fire_at,r.fired_start,e.title,e.starts_at,e.ends_at,e.timezone,e.location,e.recurrence_rule,e.recurrence_exdates";

/** Reminders due within a day, for the open app; none when in-app is off. */
export async function upcomingReminders(
  db: D1Database,
  organizationId: string,
  userId: string,
  now = Date.now(),
): Promise<UpcomingReminder[]> {
  if (!(await readReminderSettings(db, organizationId, userId)).inApp) return [];
  const rows = await db
    .prepare(
      `SELECT ${EVENT_COLUMNS} FROM calendar_event_reminder r JOIN calendar_event e ON e.id=r.event_id AND e.organization_id=r.organization_id WHERE r.organization_id=? AND r.fire_at IS NOT NULL AND r.fire_at>? AND r.fire_at<=? ORDER BY r.fire_at,r.id LIMIT 50`,
    )
    .bind(organizationId, iso(now - 60_000), iso(now + 24 * 60 * 60_000))
    .all<DueRow>();
  return rows.results.flatMap((row) => {
    // A repeating event shows the occurrence the reminder is for.
    const occurrence = occurrenceDue(row, row.offset_minutes, Date.parse(row.fire_at));
    return occurrence
      ? [
          {
            eventId: row.event_id,
            title: row.title,
            start: iso(Date.parse(occurrence.start)),
            end: iso(Date.parse(occurrence.end)),
            timezone: row.timezone,
            location: row.location,
            offset: row.offset_minutes,
            dueAt: row.fire_at,
          },
        ]
      : [];
  });
}

/** "Tue 3 Nov, 10:00" in the event's own zone, with the zone named. */
export function reminderWhen(event: Timed) {
  const zone = (() => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: event.timezone });
      return event.timezone;
    } catch {
      return "UTC";
    }
  })();
  const start = new Date(event.start);
  const day = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(start);
  const midnight = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  if (midnight.format(start) === "00:00:00" && midnight.format(new Date(event.end)) === "00:00:00")
    return `${day} (all day)`;
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(start);
  return `${day}, ${time} (${zone})`;
}

/**
 * Sends the reminders that are due. Reads only, unless one is due: an idle
 * service writes nothing here. Imports and restores never reach this with a
 * fresh instant; a row found later than the grace period is cleared unsent.
 */
export async function dispatchDueReminders(
  env: AppBindings,
  options: {
    now?: number;
    log?: Logger;
    sender?: EmailSender;
    limit?: number;
    /** The app's origin when `APP_URL` is unset (local development). */
    appUrl?: string;
  } = {},
) {
  const now = options.now ?? Date.now(),
    db = env.DB;
  const due = await db
    .prepare(
      `SELECT ${EVENT_COLUMNS} FROM calendar_event_reminder r JOIN calendar_event e ON e.id=r.event_id AND e.organization_id=r.organization_id WHERE r.fire_at IS NOT NULL AND r.fire_at<=? ORDER BY r.fire_at,r.id LIMIT ?`,
    )
    .bind(iso(now), Math.min(options.limit ?? SWEEP_LIMIT, SWEEP_LIMIT))
    .all<DueRow>();
  const result = { claimed: 0, sent: 0, missed: 0, capped: 0, failed: 0 };
  let sender = options.sender;
  for (const row of due.results) {
    const series = seriesOf(row),
      occurrence = occurrenceDue(row, row.offset_minutes, Date.parse(row.fire_at)),
      // A removed or moved occurrence keeps the start the reminder last fired for.
      firedStart = occurrence?.start ?? row.fired_start,
      // A repeating event is planned for its next occurrence in the same write.
      next = series ? nextSeriesFire(series, row.offset_minutes, now, firedStart) : null;
    // Compare-and-set: only the sweep that replaces this exact instant sends it.
    const claim = await db
      .prepare(
        "UPDATE calendar_event_reminder SET fire_at=?,fired_start=?,fired_at=? WHERE id=? AND fire_at=? RETURNING id",
      )
      .bind(next, firedStart, occurrence ? now : null, row.id, row.fire_at)
      .first<{ id: string }>();
    if (!claim) continue;
    result.claimed++;
    // The occurrence was removed or moved after planning: nothing to announce.
    if (!occurrence) continue;
    if (now - Date.parse(row.fire_at) > REMINDER_GRACE_MS) {
      result.missed++;
      continue;
    }
    const recent = await db
      .prepare(
        "SELECT count(*) AS fired FROM calendar_event_reminder WHERE organization_id=? AND fired_at>?",
      )
      .bind(row.organization_id, now - 24 * 60 * 60_000)
      .first<{ fired: number }>();
    if ((recent?.fired ?? 0) > REMINDER_DAILY_LIMIT) {
      result.capped++;
      continue;
    }
    const people = await db
      .prepare(
        `SELECT u.email FROM member m JOIN user u ON u.id=m.user_id LEFT JOIN calendar_reminder_setting s ON s.organization_id=m.organization_id AND s.user_id=m.user_id WHERE m.organization_id=? AND u.email_verified=1 AND COALESCE(s.by_mail,1)=1 AND ${unrestrictedSql("account_suspension", "u.id")} ORDER BY m.created_at,u.id LIMIT ?`,
      )
      .bind(row.organization_id, REMINDER_RECIPIENT_LIMIT)
      .all<{ email: string }>();
    const event = occurrence;
    // Subscribed devices of people who left reminders in senlo on; a no-op
    // while the environment has no Web Push keys (ADR 0223).
    await notifyEventReminder(
      env,
      row.organization_id,
      {
        eventId: row.event_id,
        offset: row.offset_minutes,
        title: row.title,
        when: reminderWhen(event),
        location: row.location,
      },
      options.log ?? quiet,
    );
    for (const person of people.results) {
      try {
        sender ??= createEmailSender(env);
        await outboundDeadline(
          "calendar.reminder_email",
          `email:${sender.provider}`,
          sender.send(
            templates.eventReminder(env.PRODUCT_DISPLAY_NAME, person.email, {
              title: row.title,
              when: reminderWhen(event),
              location: row.location,
              offset: reminderLabel(row.offset_minutes),
              url: `${env.APP_URL || options.appUrl || ""}/app?view=calendar`,
            }),
          ),
          OUTBOUND_TIMEOUT_MS,
        );
        result.sent++;
      } catch (error) {
        result.failed++;
        if (options.log)
          logOutboundFailure(
            options.log,
            "calendar.reminder_email_failed",
            "calendar.reminder_email",
            error,
            `email:${sender?.provider ?? "unconfigured"}`,
          );
      }
    }
  }
  // Repeating events with nothing planned: saved with a first occurrence already
  // past, or changed since. Reads only; writes when there is an instant to plan.
  const idle = await db
    .prepare(
      `SELECT ${EVENT_COLUMNS} FROM calendar_event_reminder r JOIN calendar_event e ON e.id=r.event_id AND e.organization_id=r.organization_id WHERE r.fire_at IS NULL AND e.recurrence_rule IS NOT NULL AND (e.series_until IS NULL OR e.series_until>?) ORDER BY r.id LIMIT ?`,
    )
    .bind(iso(now), SWEEP_LIMIT)
    .all<DueRow>();
  for (const row of idle.results) {
    const next = nextSeriesFire(seriesOf(row)!, row.offset_minutes, now, row.fired_start);
    if (next)
      await db
        .prepare("UPDATE calendar_event_reminder SET fire_at=? WHERE id=? AND fire_at IS NULL")
        .bind(next, row.id)
        .run();
  }
  if (result.capped) options.log?.warn("calendar.reminder_capped", { capped: result.capped });
  return result;
}
