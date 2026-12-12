import { isReminderOffset, MAX_EVENT_REMINDERS, normalizeReminders } from "./calendar-reminders.ts";
import {
  formatIcsTime,
  IcsError,
  icsTimeToInstant,
  instantToIcsTime,
  isValidZone,
  parseBasicTime,
  parseCalendar,
  parseRecurrenceRule,
  serializeRecurrenceRule,
  type IcsEvent,
  type IcsEventInput,
  type IcsTime,
} from "./icalendar/index.ts";

/** Import and export of `.ics` files (ADR 0238). Platform-free: the app
 * previews a file with the same code the server imports it with. */

/** Most characters of `.ics` text one import accepts (about 2 MiB of ASCII). */
export const MAX_IMPORT_CHARACTERS = 2 * 1024 * 1024;
/** Most events, counting edited occurrences, one import stores. */
export const MAX_IMPORT_EVENTS = 2000;
/** Most edited occurrences kept per imported series. */
const MAX_IMPORT_OVERRIDES = 50;

export type ImportSkipReason =
  | "unreadable"
  | "cancelled"
  | "too_many"
  | "orphan_occurrence"
  | "duplicate_in_file";
export type ImportNote = "repeat_rule_dropped" | "extra_dates_dropped" | "zone_guessed";

interface ImportedFields {
  title: string;
  /** ISO 8601 instants. */
  start: string;
  end: string;
  timezone: string;
  location: string;
  attendees: string;
  reminders: number[];
}
export interface ImportedOccurrence extends ImportedFields {
  /** The occurrence it replaces, as the series' occurrence key. */
  key: string;
}
export interface ImportedEvent extends ImportedFields {
  uid: string;
  /** Normalised RRULE, or null for a single event. */
  recurrence: string | null;
  /** Occurrence keys removed from the series (EXDATE and edited occurrences). */
  removed: string[];
  occurrences: ImportedOccurrence[];
}
export interface ImportPlan {
  events: ImportedEvent[];
  skipped: { reason: ImportSkipReason; count: number }[];
  notes: { note: ImportNote; count: number }[];
  /** ISO instants of the earliest start and latest end, or null when empty. */
  first: string | null;
  last: string | null;
}

const clip = (value: string, max: number) => {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) : text;
};

function zoneOf(time: IcsTime, fallback: string) {
  if (time.kind === "zoned") return isValidZone(time.zone) ? time.zone : fallback;
  if (time.kind === "utc") return "UTC";
  return fallback;
}

function fields(event: IcsEvent, fallback: string): ImportedFields | null {
  const timezone = zoneOf(event.start, fallback);
  const start = icsTimeToInstant(event.start, timezone);
  let end = icsTimeToInstant(event.end, timezone);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  // A file may give no end, or an end at the start: keep a visible event.
  if (end <= start) end = start + (event.allDay ? 86_400_000 : 30 * 60_000);
  const reminders = normalizeReminders(
    event.alarms
      .map((alarm) =>
        alarm.trigger.kind === "relative" && alarm.trigger.related === "start"
          ? -alarm.trigger.seconds / 60
          : Number.NaN,
      )
      .filter((minutes) => isReminderOffset(minutes))
      .slice(0, MAX_EVENT_REMINDERS),
  );
  return {
    title: clip(event.summary, 200) || "(No title)",
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    timezone,
    location: clip(event.location, 500),
    attendees: clip(event.attendees.map((attendee) => attendee.email).join(", "), 2000),
    reminders,
  };
}

/** The key senlo gives the occurrence a file time names, in the series' zone. */
function occurrenceKey(time: IcsTime, timezone: string) {
  return formatIcsTime(instantToIcsTime(icsTimeToInstant(time, timezone), timezone));
}

/**
 * Reads `.ics` text into the events an import would store. Nothing from the
 * file is trusted: text is clipped, unknown zones fall back to `fallbackZone`
 * (the viewer's zone, also used for floating and all-day times) and everything
 * left out is counted by reason. Throws `IcsError` when the text is not a
 * calendar at all.
 */
export function planCalendarImport(text: string, fallbackZone: string): ImportPlan {
  if (text.length > MAX_IMPORT_CHARACTERS)
    throw new IcsError("too_large", "The file is too large.");
  const zone = isValidZone(fallbackZone) ? fallbackZone : "UTC";
  const calendar = parseCalendar(text, {
    maxLength: MAX_IMPORT_CHARACTERS,
    maxEvents: MAX_IMPORT_EVENTS * 2,
    zone,
  });
  const skipped = new Map<ImportSkipReason, number>(),
    notes = new Map<ImportNote, number>();
  const skip = (reason: ImportSkipReason, count = 1) =>
    skipped.set(reason, (skipped.get(reason) ?? 0) + count);
  const note = (name: ImportNote) => notes.set(name, (notes.get(name) ?? 0) + 1);
  for (const entry of calendar.skipped)
    skip(entry.reason === "too_many_events" ? "too_many" : "unreadable", entry.count);

  const events = new Map<string, ImportedEvent>();
  const overrides: IcsEvent[] = [];
  let stored = 0;
  for (const event of calendar.events) {
    if (event.status === "cancelled") {
      skip("cancelled");
      continue;
    }
    if (event.recurrenceId) {
      overrides.push(event);
      continue;
    }
    // Without a UID a second import could not recognise the event.
    if (event.notes.includes("missing_uid") || !event.uid) {
      skip("unreadable");
      continue;
    }
    if (events.has(event.uid)) {
      skip("duplicate_in_file");
      continue;
    }
    if (stored >= MAX_IMPORT_EVENTS) {
      skip("too_many");
      continue;
    }
    const base = fields(event, zone);
    if (!base) {
      skip("unreadable");
      continue;
    }
    let recurrence: string | null = null;
    if (event.rule) {
      try {
        recurrence = serializeRecurrenceRule(event.rule);
      } catch {
        note("repeat_rule_dropped");
      }
    } else if (
      event.notes.includes("recurrence_unsupported") ||
      event.notes.includes("recurrence_invalid")
    )
      note("repeat_rule_dropped");
    if (event.rdates.length) note("extra_dates_dropped");
    if (event.notes.includes("zone_unresolved")) note("zone_guessed");
    events.set(event.uid, {
      ...base,
      uid: event.uid.slice(0, 255),
      recurrence,
      removed: recurrence
        ? [...new Set(event.exdates.map((time) => occurrenceKey(time, base.timezone)))].slice(
            0,
            500,
          )
        : [],
      occurrences: [],
    });
    stored++;
  }
  for (const event of overrides) {
    const series = events.get(event.uid);
    if (!series?.recurrence || event.thisAndFuture) {
      skip("orphan_occurrence");
      continue;
    }
    if (stored >= MAX_IMPORT_EVENTS || series.occurrences.length >= MAX_IMPORT_OVERRIDES) {
      skip("too_many");
      continue;
    }
    const base = fields(event, series.timezone);
    if (!base) {
      skip("unreadable");
      continue;
    }
    const key = occurrenceKey(event.recurrenceId!, series.timezone);
    if (series.occurrences.some((occurrence) => occurrence.key === key)) {
      skip("duplicate_in_file");
      continue;
    }
    series.occurrences.push({ ...base, key });
    if (!series.removed.includes(key)) series.removed.push(key);
    stored++;
  }
  const all = [...events.values()];
  const starts = all.map((event) => event.start).sort(),
    ends = all.map((event) => event.end).sort();
  return {
    events: all,
    skipped: [...skipped].map(([reason, count]) => ({ reason, count })),
    notes: [...notes].map(([name, count]) => ({ note: name, count })),
    first: starts[0] ?? null,
    last: ends.at(-1) ?? null,
  };
}

/** What a person reads for each reason an item was left out or changed. */
export const IMPORT_SKIP_LABELS: Record<ImportSkipReason | "duplicate", string> = {
  duplicate: "already in your calendar",
  unreadable: "could not be read",
  cancelled: "cancelled in the file",
  too_many: "beyond the limit for one import",
  orphan_occurrence: "changed occurrences without their repeating event",
  duplicate_in_file: "repeated in the file",
};
export const IMPORT_NOTE_LABELS: Record<ImportNote, string> = {
  repeat_rule_dropped: "repeat rules this calendar does not support; imported once",
  extra_dates_dropped: "repeating events with extra dates; the extra dates are left out",
  zone_guessed: "events with an unknown time zone; times are kept as written",
};

/** A stored event, as the export needs it. */
export interface ExportedEvent {
  id: string;
  uid: string | null;
  title: string;
  start: string;
  end: string;
  timezone: string;
  location: string;
  recurrence: string | null;
  removed: string;
  seriesId: string | null;
  occurrence: string | null;
  reminders: readonly number[];
}

/** An occurrence key as an iCalendar time of the series: a date for an
 * all-day series, otherwise its wall clock in the series' zone. */
function parseKey(key: string, timezone: string, allDay: boolean): IcsTime | null {
  try {
    const parsed = parseBasicTime(key);
    if (parsed.kind === "date") return parsed;
    if (allDay) return { kind: "date", date: parsed.local.slice(0, 10) };
    return parsed.kind === "utc"
      ? { kind: "utc", local: parsed.local }
      : { kind: "zoned", local: parsed.local, zone: timezone };
  } catch {
    return null;
  }
}

const isMidnight = (instant: string, timezone: string) => {
  const time = instantToIcsTime(Date.parse(instant), timezone);
  return time.kind !== "date" && time.local.endsWith("T00:00:00");
};
/** Midnight to a later midnight in the event's zone is an all-day event (ADR 0207). */
function exportTimes(event: Pick<ExportedEvent, "start" | "end" | "timezone">) {
  const start = instantToIcsTime(Date.parse(event.start), event.timezone),
    end = instantToIcsTime(Date.parse(event.end), event.timezone);
  if (
    start.kind !== "date" &&
    end.kind !== "date" &&
    isMidnight(event.start, event.timezone) &&
    isMidnight(event.end, event.timezone)
  )
    return {
      start: { kind: "date", date: start.local.slice(0, 10) } as IcsTime,
      end: { kind: "date", date: end.local.slice(0, 10) } as IcsTime,
    };
  return { start, end };
}

/**
 * The iCalendar events of stored rows. A series and the occurrences edited out
 * of it share one UID; the edits carry RECURRENCE-ID. `domain` only makes
 * generated UIDs globally unique. Attendees are left out: an export or a feed
 * must not make another client send invitations or show people's addresses.
 */
export function exportEvents(rows: readonly ExportedEvent[], domain: string): IcsEventInput[] {
  const uidOf = (row: ExportedEvent) => row.uid || `${row.id}@${domain}`;
  const masters = new Map(rows.filter((row) => !row.seriesId).map((row) => [row.id, row]));
  const result: IcsEventInput[] = [];
  for (const row of rows) {
    const master = row.seriesId ? masters.get(row.seriesId) : null;
    // An edited occurrence whose series is not in this export stands alone.
    const times = exportTimes(row);
    const allDay = times.start.kind === "date";
    const override = Boolean(master && row.occurrence);
    const input: IcsEventInput = {
      uid: override ? uidOf(master!) : uidOf(row),
      summary: row.title,
      location: row.location,
      ...times,
      alarms: row.reminders.map((minutes) => ({
        action: "display" as const,
        trigger: { kind: "relative" as const, seconds: -minutes * 60, related: "start" as const },
        description: row.title,
      })),
    };
    if (override) {
      const key = parseKey(row.occurrence!, master!.timezone, allDay);
      if (!key) continue;
      input.recurrenceId = key;
    } else if (row.recurrence) {
      try {
        input.rule = parseRecurrenceRule(row.recurrence);
      } catch {
        // A rule this build cannot read exports as a single event.
      }
      const removed = row.removed
        .split(",")
        .filter(Boolean)
        .map((key) => parseKey(key, row.timezone, allDay))
        .filter((time): time is IcsTime => time !== null);
      if (input.rule && removed.length) input.exdates = removed;
    }
    result.push(input);
  }
  return result;
}
