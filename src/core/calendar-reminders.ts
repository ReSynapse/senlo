/**
 * Event reminders (ADR 0239): which offsets exist and the instant each one is
 * due. Uses `Intl` only, so the Worker and the inbox compute the same instants
 * without loading Temporal.
 */

/** Minutes before the start; 1440 is "the day before at the same clock time". */
export const REMINDER_OFFSETS = [0, 5, 10, 30, 60, 1440] as const;
export type ReminderOffset = (typeof REMINDER_OFFSETS)[number];
export const MAX_EVENT_REMINDERS = 5;
/** All-day events have no clock time; their reminders count from this local hour. */
export const ALL_DAY_REMINDER_HOUR = 9;

export function isReminderOffset(value: number): value is ReminderOffset {
  return (REMINDER_OFFSETS as readonly number[]).includes(value);
}

export function reminderLabel(offset: number) {
  if (offset === 0) return "At start";
  if (offset === 60) return "1 hour before";
  if (offset === 1440) return "1 day before";
  return `${offset} minutes before`;
}

/** Sorted, de-duplicated offsets; unknown values are dropped. */
export function normalizeReminders(values: readonly number[]) {
  return [...new Set(values.filter(isReminderOffset))]
    .sort((a, b) => a - b)
    .slice(0, MAX_EVENT_REMINDERS);
}

interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}
const formats = new Map<string, Intl.DateTimeFormat>();
function wallOf(ms: number, timezone: string): Wall {
  let format = formats.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formats.set(timezone, format);
  }
  const wall = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  for (const part of format.formatToParts(new Date(ms)))
    if (part.type in wall) wall[part.type as keyof Wall] = Number(part.value);
  return wall;
}
const utc = (wall: Wall) =>
  Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
/** The instant a wall-clock time names in a zone. A time skipped by a clock
 * change resolves to the instant just after the gap. */
function instantOf(wall: Wall, timezone: string) {
  const target = utc(wall);
  let guess = target;
  for (let attempt = 0; attempt < 3; attempt++) {
    const difference = target - utc(wallOf(guess, timezone));
    if (!difference) break;
    guess += difference;
  }
  return guess;
}

type Timed = { start: string; end: string; timezone: string };

/** Midnight to a later midnight in the event's own zone (ADR 0207). */
export function isAllDayEvent(event: Timed) {
  const start = Date.parse(event.start),
    end = Date.parse(event.end);
  if (!(end > start)) return false;
  const midnight = (wall: Wall) => wall.hour === 0 && wall.minute === 0 && wall.second === 0;
  try {
    return midnight(wallOf(start, event.timezone)) && midnight(wallOf(end, event.timezone));
  } catch {
    return false;
  }
}

/**
 * When a reminder is due, as epoch milliseconds.
 *
 * - Minute and hour offsets are elapsed time before the start.
 * - "1 day before" keeps the clock time on the previous calendar day in the
 *   event's zone, so a clock change in between does not move it by an hour.
 * - An all-day event counts from 09:00 on its first day in its own zone.
 */
export function reminderInstant(event: Timed, offset: number) {
  const start = Date.parse(event.start);
  let zone = event.timezone;
  let wall: Wall;
  try {
    wall = wallOf(start, zone);
  } catch {
    zone = "UTC";
    wall = wallOf(start, zone);
  }
  const allDay = isAllDayEvent({ ...event, timezone: zone });
  const anchorWall = allDay ? { ...wall, hour: ALL_DAY_REMINDER_HOUR, minute: 0, second: 0 } : wall;
  const days = Math.floor(offset / 1440),
    minutes = offset % 1440;
  const anchor =
    !allDay && days === 0 ? start : instantOf({ ...anchorWall, day: anchorWall.day - days }, zone);
  return anchor - minutes * 60_000;
}

export const reminderInstantIso = (event: Timed, offset: number) =>
  new Date(reminderInstant(event, offset)).toISOString();
