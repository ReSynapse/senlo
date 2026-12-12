import type { CalendarEvent } from "../../../../src/core/contracts/mail.ts";
import type { CalendarColor } from "../../../../src/core/contracts/calendars.ts";
import { eventLocal } from "../../../../src/core/models/calendar.ts";

/** Hermes may lack `Intl.supportedValuesOf`; a short list of common zones stands in. */
const COMMON_ZONES = [
  "UTC",
  "Europe/London",
  "Europe/Dublin",
  "Europe/Lisbon",
  "Europe/Brussels",
  "Europe/Amsterdam",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Madrid",
  "Europe/Rome",
  "Europe/Zurich",
  "Europe/Stockholm",
  "Europe/Warsaw",
  "Europe/Athens",
  "Europe/Helsinki",
  "Europe/Istanbul",
  "Africa/Lagos",
  "Africa/Cairo",
  "Africa/Johannesburg",
  "Africa/Nairobi",
  "Asia/Dubai",
  "Asia/Karachi",
  "Asia/Kolkata",
  "Asia/Bangkok",
  "Asia/Singapore",
  "Asia/Hong_Kong",
  "Asia/Shanghai",
  "Asia/Seoul",
  "Asia/Tokyo",
  "Australia/Perth",
  "Australia/Sydney",
  "Pacific/Auckland",
  "Pacific/Honolulu",
  "America/Anchorage",
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "America/Toronto",
  "America/Mexico_City",
  "America/Bogota",
  "America/Sao_Paulo",
  "America/Argentina/Buenos_Aires",
];
function listZones() {
  try {
    const supported = (
      Intl as { supportedValuesOf?: (key: "timeZone") => string[] }
    ).supportedValuesOf?.("timeZone");
    if (supported?.length) return ["UTC", ...supported.filter((zone) => zone !== "UTC")];
  } catch {
    /* Fall back to the common list. */
  }
  return COMMON_ZONES;
}
export const timezones = listZones();
export const deviceTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
/** Whether this runtime can format times in a zone name someone typed. */
export function knownTimezone(zone: string) {
  if (!zone.trim()) return false;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: zone.trim() });
    return true;
  } catch {
    return false;
  }
}

export const COLOR_LABELS: Record<CalendarColor, string> = {
  violet: "Violet",
  blue: "Blue",
  sage: "Green",
  amber: "Amber",
  rose: "Rose",
};

/** A `YYYY-MM-DD` date read as a calendar date, independent of any zone. */
const civil = (date: string) => new Date(`${date}T12:00:00Z`);
const format = (options: Intl.DateTimeFormatOptions, date: Date) =>
  new Intl.DateTimeFormat(undefined, { ...options, timeZone: options.timeZone ?? "UTC" }).format(
    date,
  );

export function dayLabel(date: string) {
  return format({ weekday: "long", month: "long", day: "numeric" }, civil(date));
}
export function weekdayShort(date: string) {
  return format({ weekday: "short" }, civil(date));
}
export function monthTitle(month: string) {
  return format({ month: "long", year: "numeric" }, civil(`${month}-01`));
}
/** "Nov 10 – 16, 2026", built by hand because Hermes lacks `formatRange`. */
export function weekTitle(first: string, last: string) {
  const month = (date: string) => format({ month: "short" }, civil(date));
  const day = (date: string) => Number(date.slice(8, 10));
  const sameYear = first.slice(0, 4) === last.slice(0, 4);
  if (first.slice(0, 7) === last.slice(0, 7))
    return `${month(first)} ${day(first)} – ${day(last)}, ${first.slice(0, 4)}`;
  return sameYear
    ? `${month(first)} ${day(first)} – ${month(last)} ${day(last)}, ${first.slice(0, 4)}`
    : `${month(first)} ${day(first)}, ${first.slice(0, 4)} – ${month(last)} ${day(last)}, ${last.slice(0, 4)}`;
}
export function timeLabelIn(instant: string, timezone: string) {
  return new Intl.DateTimeFormat(undefined, {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(instant));
}
export function eventSummary(event: CalendarEvent, timezone: string) {
  const options: Intl.DateTimeFormatOptions = {
    timeZone: timezone,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  };
  const value = new Intl.DateTimeFormat(undefined, options);
  return `${value.format(new Date(event.start))} – ${value.format(new Date(event.end))} · ${timezone}`;
}
/** All-day dates read in the event's own zone: "Nov 3 · All day" or "Nov 3 – Nov 5 · All day". */
export function allDaySummary(event: CalendarEvent) {
  const first = eventLocal(event.start, event.timezone).slice(0, 10);
  const end = civil(eventLocal(event.end, event.timezone).slice(0, 10));
  end.setUTCDate(end.getUTCDate() - 1);
  const short = (date: Date) => format({ month: "short", day: "numeric" }, date);
  const start = civil(first);
  return `${
    start.getTime() >= end.getTime() ? short(start) : `${short(start)} – ${short(end)}`
  } · All day`;
}
/** "Wed, Nov 12" for a form's `YYYY-MM-DD` value. */
export function formDate(date: string) {
  try {
    return format(
      { weekday: "short", month: "short", day: "numeric", year: "numeric" },
      civil(date),
    );
  } catch {
    return date;
  }
}
/** "10:30" for a form's `YYYY-MM-DDTHH:mm` value, in the device's own style. */
export function formTime(local: string) {
  const [hour, minute] = local.slice(11, 16).split(":").map(Number);
  if (hour === undefined || minute === undefined || Number.isNaN(hour)) return local.slice(11, 16);
  return format(
    { hour: "2-digit", minute: "2-digit" },
    new Date(Date.UTC(2026, 0, 1, hour, minute)),
  );
}
