/** Writes iCalendar text (RFC 5545) other clients accept: CRLF lines folded at
 * 75 octets, escaped text, and a VTIMEZONE for every zone used. Values that
 * could break out of a line (line breaks, control characters) are removed, so
 * caller-supplied text cannot inject properties. */

import type { IcsAlarm, IcsAttendee, IcsEventInput } from "./model.ts";
import { serializeRecurrenceRule } from "./recurrence.ts";
import {
  type IcsTime,
  civilFromDays,
  civilToEpoch,
  daysFromCivil,
  daysInMonth,
  epochToCivil,
  formatCivil,
  formatIcsTime,
  parseCivil,
  weekdayOfDays,
  zoneOffsetMs,
} from "./time.ts";

export interface IcsCalendarInput {
  /** iTIP method such as `REQUEST`, `REPLY`, `CANCEL` or `PUBLISH`. */
  method?: string;
  productId?: string;
  /** X-WR-CALNAME, shown by subscribing clients. */
  name?: string;
  events: IcsEventInput[];
}

export interface IcsSerializeOptions {
  /** DTSTAMP for events without one, and the year VTIMEZONE rules are read from. */
  now?: Date;
}

const encoder = new TextEncoder();
const WEEKDAY_CODES = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

function plain(value: string) {
  let text = "";
  for (const char of value) text += char < " " || char === "\u007f" ? " " : char;
  return text;
}

function escapeText(value: string) {
  let text = "";
  for (const char of value.replaceAll("\r\n", "\n").replaceAll("\r", "\n")) {
    if (char === "\n") text += "\\n";
    else if (char === "\\" || char === ";" || char === ",") text += `\\${char}`;
    else if (char >= " " && char !== "\u007f") text += char;
  }
  return text;
}

function parameter(value: string) {
  // RFC 6868: a caret escapes itself and stands in for a double quote.
  const text = plain(value).replaceAll("^", "^^").replaceAll('"', "^'");
  return /[:;,]/.test(text) ? `"${text}"` : text;
}

/** Folds one content line so no physical line exceeds 75 octets. */
function fold(line: string) {
  if (encoder.encode(line).length <= 75) return line;
  const parts: string[] = [];
  let current = "";
  let size = 0;
  for (const char of line) {
    const width = encoder.encode(char).length;
    // Continuation lines start with one space, which counts toward the 75.
    if (size + width > (parts.length ? 74 : 75)) {
      parts.push(current);
      current = "";
      size = 0;
    }
    current += char;
    size += width;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

function stamp(instant: string | Date) {
  const civil = epochToCivil(new Date(instant).getTime());
  return `${formatCivil(civil).replaceAll("-", "").replaceAll(":", "")}Z`;
}

function timeProperty(name: string, time: IcsTime) {
  if (time.kind === "date") return `${name};VALUE=DATE:${formatIcsTime(time)}`;
  if (time.kind === "zoned") return `${name};TZID=${parameter(time.zone)}:${formatIcsTime(time)}`;
  return `${name}:${formatIcsTime(time)}`;
}

function timeList(name: string, times: IcsTime[]) {
  // One property per value keeps mixed zones and value types unambiguous.
  return times.map((time) => timeProperty(name, time));
}

function offsetText(ms: number) {
  const seconds = Math.round(Math.abs(ms) / 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  const base = `${ms < 0 ? "-" : "+"}${pad(Math.floor(seconds / 3600))}${pad(Math.floor((seconds % 3600) / 60))}`;
  return seconds % 60 ? `${base}${pad(seconds % 60)}` : base;
}

/** The instants in `year` at which a zone's UTC offset changes. */
function transitions(zone: string, year: number) {
  const found: { instant: number; from: number; to: number }[] = [];
  const end = civilToEpoch({ year: year + 1, month: 1, day: 1, hour: 0, minute: 0, second: 0 });
  const begin = civilToEpoch({ year, month: 1, day: 1, hour: 0, minute: 0, second: 0 });
  let offset = zoneOffsetMs(zone, begin);
  for (let probe = begin + 86_400_000; probe <= end && found.length < 8; probe += 86_400_000) {
    const next = zoneOffsetMs(zone, probe);
    if (next !== offset) {
      let before = probe - 86_400_000;
      let after = probe;
      while (after - before > 1000) {
        const middle = Math.floor((before + after) / 2000) * 1000;
        if (zoneOffsetMs(zone, middle) === offset) before = middle;
        else after = middle;
      }
      found.push({ instant: after, from: offset, to: next });
      offset = next;
    }
  }
  return found;
}

/** A VTIMEZONE describing the zone's current rules: yearly observances when
 * the year has the usual two changes, the fixed offset when it has none, and
 * the listed changes otherwise. */
function timezoneLines(zone: string, year: number) {
  const lines = ["BEGIN:VTIMEZONE", `TZID:${plain(zone)}`];
  const changes = transitions(zone, year);
  if (!changes.length) {
    const offset = offsetText(
      zoneOffsetMs(zone, civilToEpoch({ year, month: 7, day: 1, hour: 0, minute: 0, second: 0 })),
    );
    lines.push(
      "BEGIN:STANDARD",
      "DTSTART:19700101T000000",
      `TZOFFSETFROM:${offset}`,
      `TZOFFSETTO:${offset}`,
      "END:STANDARD",
    );
  }
  for (const change of changes) {
    // The onset is written on the wall clock in force just before the change.
    const local = epochToCivil(change.instant + change.from);
    const kind = change.to > change.from ? "DAYLIGHT" : "STANDARD";
    lines.push(
      `BEGIN:${kind}`,
      `DTSTART:${formatCivil(local).replaceAll("-", "").replaceAll(":", "")}`,
      `TZOFFSETFROM:${offsetText(change.from)}`,
      `TZOFFSETTO:${offsetText(change.to)}`,
    );
    if (changes.length === 2) {
      const days = daysFromCivil(local.year, local.month, local.day);
      const last = local.day + 7 > daysInMonth(local.year, local.month);
      const nth = last ? -1 : Math.ceil(local.day / 7);
      lines.push(
        `RRULE:FREQ=YEARLY;BYMONTH=${local.month};BYDAY=${nth}${WEEKDAY_CODES[weekdayOfDays(days)]}`,
      );
    }
    lines.push(`END:${kind}`);
  }
  lines.push("END:VTIMEZONE");
  return lines;
}

function attendeeLine(attendee: IcsAttendee) {
  const params: string[] = [];
  if (attendee.type)
    params.push(
      `CUTYPE=${plain(attendee.type)
        .toUpperCase()
        .replace(/[^A-Z-]/g, "")}`,
    );
  const role = {
    chair: "CHAIR",
    required: "REQ-PARTICIPANT",
    optional: "OPT-PARTICIPANT",
    "non-participant": "NON-PARTICIPANT",
  }[attendee.role ?? "required"];
  params.push(`ROLE=${role}`);
  if (attendee.status) params.push(`PARTSTAT=${attendee.status.toUpperCase()}`);
  if (attendee.rsvp !== undefined) params.push(`RSVP=${attendee.rsvp ? "TRUE" : "FALSE"}`);
  if (attendee.name) params.push(`CN=${parameter(attendee.name)}`);
  return `ATTENDEE;${params.join(";")}:mailto:${address(attendee.email)}`;
}

function address(value: string) {
  // Anything that is not a plain address is dropped rather than written.
  const text = plain(value).trim();
  return /^[^\s@<>";:,]+@[^\s@<>";:,]+$/.test(text) ? text : "invalid@invalid.invalid";
}

function durationText(seconds: number) {
  const total = Math.abs(Math.trunc(seconds));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  let text = `${seconds < 0 ? "-" : ""}P`;
  if (days) text += `${days}D`;
  if (hours || minutes || rest || !days) {
    text += "T";
    if (hours) text += `${hours}H`;
    if (minutes) text += `${minutes}M`;
    if (rest || (!hours && !minutes)) text += `${rest}S`;
  }
  return text;
}

function alarmLines(alarm: IcsAlarm) {
  const action =
    alarm.action === "email" ? "EMAIL" : alarm.action === "audio" ? "AUDIO" : "DISPLAY";
  const trigger =
    alarm.trigger.kind === "absolute"
      ? `TRIGGER;VALUE=DATE-TIME:${stamp(alarm.trigger.instant)}`
      : `TRIGGER${alarm.trigger.related === "end" ? ";RELATED=END" : ""}:${durationText(alarm.trigger.seconds)}`;
  return [
    "BEGIN:VALARM",
    `ACTION:${action}`,
    trigger,
    `DESCRIPTION:${escapeText(alarm.description ?? "Reminder")}`,
    "END:VALARM",
  ];
}

function eventLines(event: IcsEventInput, now: Date) {
  const lines = [
    "BEGIN:VEVENT",
    `UID:${escapeText(event.uid)}`,
    `DTSTAMP:${stamp(event.stamp ?? now)}`,
    timeProperty("DTSTART", event.start),
    timeProperty("DTEND", event.end),
  ];
  if (event.recurrenceId) {
    const line = timeProperty("RECURRENCE-ID", event.recurrenceId);
    lines.push(
      event.thisAndFuture
        ? line.replace("RECURRENCE-ID", "RECURRENCE-ID;RANGE=THISANDFUTURE")
        : line,
    );
  }
  if (event.rule) lines.push(`RRULE:${serializeRecurrenceRule(event.rule)}`);
  if (event.rdates?.length) lines.push(...timeList("RDATE", event.rdates));
  if (event.exdates?.length) lines.push(...timeList("EXDATE", event.exdates));
  lines.push(`SUMMARY:${escapeText(event.summary ?? "")}`);
  if (event.description) lines.push(`DESCRIPTION:${escapeText(event.description)}`);
  if (event.location) lines.push(`LOCATION:${escapeText(event.location)}`);
  if (event.url && /^https?:\/\//i.test(event.url))
    lines.push(`URL:${plain(event.url).replaceAll(" ", "%20")}`);
  if (event.status) lines.push(`STATUS:${event.status.toUpperCase()}`);
  if (event.transparency) lines.push(`TRANSP:${event.transparency.toUpperCase()}`);
  lines.push(`SEQUENCE:${Math.max(0, Math.trunc(event.sequence ?? 0))}`);
  if (event.created) lines.push(`CREATED:${stamp(event.created)}`);
  if (event.lastModified) lines.push(`LAST-MODIFIED:${stamp(event.lastModified)}`);
  if (event.organizer) {
    const params = [
      event.organizer.name ? `;CN=${parameter(event.organizer.name)}` : "",
      event.organizer.sentBy ? `;SENT-BY="mailto:${address(event.organizer.sentBy)}"` : "",
    ].join("");
    lines.push(`ORGANIZER${params}:mailto:${address(event.organizer.email)}`);
  }
  for (const attendee of event.attendees ?? []) lines.push(attendeeLine(attendee));
  for (const alarm of event.alarms ?? []) lines.push(...alarmLines(alarm));
  lines.push("END:VEVENT");
  return lines;
}

/** The zones an event's values name, with the year its start falls in. */
function zonesOf(event: IcsEventInput) {
  const times = [
    event.start,
    event.end,
    event.recurrenceId,
    ...(event.rdates ?? []),
    ...(event.exdates ?? []),
  ];
  return times.flatMap((time) => (time?.kind === "zoned" ? [time.zone] : []));
}

/** Serialises a calendar. Each zoned time gets a matching VTIMEZONE. */
export function serializeCalendar(calendar: IcsCalendarInput, options: IcsSerializeOptions = {}) {
  const now = options.now ?? new Date();
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${escapeText(calendar.productId ?? "-//senlo//Calendar//EN")}`,
    "CALSCALE:GREGORIAN",
  ];
  const method = calendar.method?.toUpperCase();
  if (method && /^[A-Z-]{1,40}$/.test(method)) lines.push(`METHOD:${method}`);
  if (calendar.name) lines.push(`X-WR-CALNAME:${escapeText(calendar.name)}`);
  const zones = new Map<string, number>();
  for (const event of calendar.events) {
    const year =
      event.start.kind === "date"
        ? parseCivil(event.start.date).year
        : parseCivil(event.start.local).year;
    // A series keeps running, so its rules come from the later of its start and today.
    const reference = event.rule
      ? Math.max(year, civilFromDays(Math.floor(now.getTime() / 86_400_000)).year)
      : year;
    for (const zone of zonesOf(event)) zones.set(zone, Math.max(zones.get(zone) ?? 0, reference));
  }
  for (const [zone, year] of zones) lines.push(...timezoneLines(zone, year));
  for (const event of calendar.events) lines.push(...eventLines(event, now));
  lines.push("END:VCALENDAR");
  return `${lines.map(fold).join("\r\n")}\r\n`;
}
