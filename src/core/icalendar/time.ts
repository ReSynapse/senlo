/** Calendar arithmetic and time-zone conversion for iCalendar values.
 *
 * Everything here is integer civil-date maths plus `Intl.DateTimeFormat` zone
 * lookups, so the Worker, the inbox bundle and React Native can use it without
 * loading Temporal. Wall-clock values are written `YYYY-MM-DDTHH:mm:ss`. */

import { IcsError } from "./errors.ts";

/** One iCalendar date or date-time value.
 *
 * - `date`: an all-day calendar date with no time or zone.
 * - `utc`: a wall clock in UTC (`…Z`).
 * - `zoned`: a wall clock in an IANA zone.
 * - `floating`: a wall clock in whatever zone the reader is in. */
export type IcsTime =
  | { kind: "date"; date: string }
  | { kind: "utc"; local: string }
  | { kind: "zoned"; local: string; zone: string }
  | { kind: "floating"; local: string };

export interface Civil {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export const DAY_SECONDS = 86_400;
const DAY_MS = DAY_SECONDS * 1000;

/** Days since 1970-01-01 in the proleptic Gregorian calendar. */
export function daysFromCivil(year: number, month: number, day: number) {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}

export function civilFromDays(days: number) {
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const dayOfEra = z - era * 146_097;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36_524) -
      Math.floor(dayOfEra / 146_096)) /
      365,
  );
  const dayOfYear =
    dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const mp = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { year: yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, day };
}

/** 0 is Monday, 6 is Sunday. */
export function weekdayOfDays(days: number) {
  return (((days + 3) % 7) + 7) % 7;
}

export function isLeapYear(year: number) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number) {
  return month === 2 ? (isLeapYear(year) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function daysInYear(year: number) {
  return isLeapYear(year) ? 366 : 365;
}

const pad = (value: number, width = 2) => String(value).padStart(width, "0");

export function formatCivilDate(value: { year: number; month: number; day: number }) {
  return `${pad(value.year, 4)}-${pad(value.month)}-${pad(value.day)}`;
}

export function formatCivil(value: Civil) {
  return `${formatCivilDate(value)}T${pad(value.hour)}:${pad(value.minute)}:${pad(value.second)}`;
}

const LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/** Parses `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm[:ss]`; refuses impossible values. */
export function parseCivil(value: string): Civil {
  const match = LOCAL.exec(value);
  if (!match) throw new IcsError("invalid_time", "Unreadable date or time.");
  const [year, month, day, hour, minute, second] = match
    .slice(1)
    .map((part) => (part === undefined ? 0 : Number(part))) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    throw new IcsError("invalid_time", "Impossible date or time.");
  return { year, month, day, hour, minute, second };
}

/** The wall clock read as if it were UTC, in milliseconds since the epoch. */
export function civilToEpoch(value: Civil) {
  return (
    daysFromCivil(value.year, value.month, value.day) * DAY_MS +
    (value.hour * 3600 + value.minute * 60 + value.second) * 1000
  );
}

export function epochToCivil(epoch: number): Civil {
  const days = Math.floor(epoch / DAY_MS);
  const seconds = Math.floor((epoch - days * DAY_MS) / 1000);
  return {
    ...civilFromDays(days),
    hour: Math.floor(seconds / 3600),
    minute: Math.floor((seconds % 3600) / 60),
    second: seconds % 60,
  };
}

const formatters = new Map<string, Intl.DateTimeFormat | null>();
function formatter(zone: string) {
  let format = formatters.get(zone);
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hourCycle: "h23",
        era: "short",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      format = null;
    }
    // A hostile file could name thousands of zones; keep the cache small.
    if (formatters.size > 256) formatters.clear();
    formatters.set(zone, format);
  }
  return format;
}

export function isValidZone(zone: string) {
  return zone.length > 0 && zone.length <= 100 && formatter(zone) !== null;
}

/** The engine's spelling of a zone name, or null when it is not a zone. */
export function canonicalZone(zone: string) {
  const format = isValidZone(zone) ? formatter(zone) : null;
  return format ? format.resolvedOptions().timeZone : null;
}

const UTC_ZONES = new Set(["UTC", "Etc/UTC", "GMT", "Etc/GMT", "Z"]);

/** Milliseconds to add to an instant to read the zone's wall clock. */
export function zoneOffsetMs(zone: string, epoch: number) {
  if (UTC_ZONES.has(zone)) return 0;
  const format = formatter(zone);
  if (!format) throw new IcsError("unknown_zone", "Unknown time zone.");
  const whole = Math.floor(epoch / 1000) * 1000;
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(whole)) parts[part.type] = part.value;
  const year = parts.era === "BC" ? 1 - Number(parts.year) : Number(parts.year);
  const wall =
    daysFromCivil(year, Number(parts.month), Number(parts.day)) * DAY_MS +
    (Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second)) * 1000;
  return wall - whole;
}

/** The instant of a wall clock in a zone. A time skipped by a clock change is
 * read with the offset before the change (RFC 5545 §3.3.5), so it lands after
 * the gap; a repeated time is its first occurrence. */
export function civilToInstant(value: Civil, zone: string) {
  const wall = civilToEpoch(value);
  if (UTC_ZONES.has(zone)) return wall;
  const before = zoneOffsetMs(zone, wall - DAY_MS);
  const after = zoneOffsetMs(zone, wall + DAY_MS);
  if (before === after) {
    // No change within a day either side, except a change and its reversal.
    const instant = wall - before;
    if (zoneOffsetMs(zone, instant) === before) return instant;
  }
  const candidates = [wall - before, wall - after].filter(
    (instant, index) => zoneOffsetMs(zone, instant) === (index === 0 ? before : after),
  );
  if (candidates.length) return Math.min(...candidates);
  return wall - before;
}

export function instantToCivil(epoch: number, zone: string) {
  return epochToCivil(epoch + zoneOffsetMs(zone, epoch));
}

/** The instant an iCalendar time denotes. Floating times and dates are read in
 * `fallbackZone`; a date is its midnight. */
export function icsTimeToInstant(time: IcsTime, fallbackZone = "UTC") {
  if (time.kind === "date") return civilToInstant(parseCivil(time.date), fallbackZone);
  if (time.kind === "utc") return civilToEpoch(parseCivil(time.local));
  return civilToInstant(parseCivil(time.local), time.kind === "zoned" ? time.zone : fallbackZone);
}

/** A zoned (or UTC) iCalendar time for an instant. */
export function instantToIcsTime(epoch: number, zone: string): IcsTime {
  if (UTC_ZONES.has(zone)) return { kind: "utc", local: formatCivil(epochToCivil(epoch)) };
  return { kind: "zoned", local: formatCivil(instantToCivil(epoch, zone)), zone };
}

/** `20261110`, `20261110T090000` or `20261110T090000Z`: the value form used
 * for DTSTART and as a stable occurrence key (RECURRENCE-ID). */
export function formatIcsTime(time: IcsTime) {
  if (time.kind === "date") return time.date.replaceAll("-", "");
  const basic = time.local.replaceAll("-", "").replaceAll(":", "");
  return time.kind === "utc" ? `${basic}Z` : basic;
}

const BASIC = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/;

/** Reads a basic-format value (`20261110`, `20261110T090000[Z]`). A leap
 * second is read as second 59. Returns the wall clock and whether it is a
 * date or UTC; the caller supplies the zone. */
export function parseBasicTime(value: string) {
  const match = BASIC.exec(value.trim().toUpperCase());
  if (!match) throw new IcsError("invalid_time", "Unreadable date or time.");
  const [, year, month, day, hour, minute, second, utc] = match;
  const date = `${year}-${month}-${day}`;
  if (hour === undefined) {
    parseCivil(date);
    return { kind: "date" as const, date };
  }
  const local = `${date}T${hour}:${minute}:${second === "60" ? "59" : second}`;
  parseCivil(local);
  return { kind: utc ? ("utc" as const) : ("local" as const), local };
}

/** Windows zone names (Outlook, Exchange) and their usual IANA zones, from the
 * CLDR `windowsZones` default territory mapping. */
const WINDOWS_ZONES: Record<string, string> = {
  "Dateline Standard Time": "Etc/GMT+12",
  "UTC-11": "Etc/GMT+11",
  "Hawaiian Standard Time": "Pacific/Honolulu",
  "Alaskan Standard Time": "America/Anchorage",
  "Pacific Standard Time (Mexico)": "America/Tijuana",
  "Pacific Standard Time": "America/Los_Angeles",
  "US Mountain Standard Time": "America/Phoenix",
  "Mountain Standard Time (Mexico)": "America/Mazatlan",
  "Mountain Standard Time": "America/Denver",
  "Central America Standard Time": "America/Guatemala",
  "Central Standard Time": "America/Chicago",
  "Central Standard Time (Mexico)": "America/Mexico_City",
  "Canada Central Standard Time": "America/Regina",
  "SA Pacific Standard Time": "America/Bogota",
  "Eastern Standard Time": "America/New_York",
  "US Eastern Standard Time": "America/Indiana/Indianapolis",
  "Venezuela Standard Time": "America/Caracas",
  "Paraguay Standard Time": "America/Asuncion",
  "Atlantic Standard Time": "America/Halifax",
  "SA Western Standard Time": "America/La_Paz",
  "Pacific SA Standard Time": "America/Santiago",
  "Newfoundland Standard Time": "America/St_Johns",
  "E. South America Standard Time": "America/Sao_Paulo",
  "Argentina Standard Time": "America/Argentina/Buenos_Aires",
  "SA Eastern Standard Time": "America/Cayenne",
  "Greenland Standard Time": "America/Nuuk",
  "Montevideo Standard Time": "America/Montevideo",
  "UTC-02": "Etc/GMT+2",
  "Azores Standard Time": "Atlantic/Azores",
  "Cape Verde Standard Time": "Atlantic/Cape_Verde",
  UTC: "Etc/UTC",
  "Coordinated Universal Time": "Etc/UTC",
  "GMT Standard Time": "Europe/London",
  "Greenwich Standard Time": "Atlantic/Reykjavik",
  "Morocco Standard Time": "Africa/Casablanca",
  "W. Europe Standard Time": "Europe/Berlin",
  "Central Europe Standard Time": "Europe/Budapest",
  "Romance Standard Time": "Europe/Paris",
  "Central European Standard Time": "Europe/Warsaw",
  "W. Central Africa Standard Time": "Africa/Lagos",
  "Namibia Standard Time": "Africa/Windhoek",
  "Jordan Standard Time": "Asia/Amman",
  "GTB Standard Time": "Europe/Bucharest",
  "Middle East Standard Time": "Asia/Beirut",
  "Egypt Standard Time": "Africa/Cairo",
  "E. Europe Standard Time": "Europe/Chisinau",
  "Syria Standard Time": "Asia/Damascus",
  "South Africa Standard Time": "Africa/Johannesburg",
  "FLE Standard Time": "Europe/Kiev",
  "Israel Standard Time": "Asia/Jerusalem",
  "Turkey Standard Time": "Europe/Istanbul",
  "Arabic Standard Time": "Asia/Baghdad",
  "Arab Standard Time": "Asia/Riyadh",
  "Belarus Standard Time": "Europe/Minsk",
  "Russian Standard Time": "Europe/Moscow",
  "E. Africa Standard Time": "Africa/Nairobi",
  "Iran Standard Time": "Asia/Tehran",
  "Arabian Standard Time": "Asia/Dubai",
  "Azerbaijan Standard Time": "Asia/Baku",
  "Mauritius Standard Time": "Indian/Mauritius",
  "Georgian Standard Time": "Asia/Tbilisi",
  "Caucasus Standard Time": "Asia/Yerevan",
  "Afghanistan Standard Time": "Asia/Kabul",
  "West Asia Standard Time": "Asia/Tashkent",
  "Pakistan Standard Time": "Asia/Karachi",
  "India Standard Time": "Asia/Kolkata",
  "Sri Lanka Standard Time": "Asia/Colombo",
  "Nepal Standard Time": "Asia/Kathmandu",
  "Central Asia Standard Time": "Asia/Almaty",
  "Bangladesh Standard Time": "Asia/Dhaka",
  "Myanmar Standard Time": "Asia/Yangon",
  "SE Asia Standard Time": "Asia/Bangkok",
  "China Standard Time": "Asia/Shanghai",
  "Singapore Standard Time": "Asia/Singapore",
  "W. Australia Standard Time": "Australia/Perth",
  "Taipei Standard Time": "Asia/Taipei",
  "Tokyo Standard Time": "Asia/Tokyo",
  "Korea Standard Time": "Asia/Seoul",
  "Cen. Australia Standard Time": "Australia/Adelaide",
  "AUS Central Standard Time": "Australia/Darwin",
  "E. Australia Standard Time": "Australia/Brisbane",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "West Pacific Standard Time": "Pacific/Port_Moresby",
  "Tasmania Standard Time": "Australia/Hobart",
  "Central Pacific Standard Time": "Pacific/Guadalcanal",
  "New Zealand Standard Time": "Pacific/Auckland",
  "UTC+12": "Etc/GMT-12",
  "Fiji Standard Time": "Pacific/Fiji",
  "Tonga Standard Time": "Pacific/Tongatapu",
  "Samoa Standard Time": "Pacific/Apia",
};

export function windowsZoneNames() {
  return Object.keys(WINDOWS_ZONES);
}

/** The IANA zone a TZID names: an IANA name, a vendor-prefixed IANA name
 * (`/mozilla.org/20050126_1/Europe/Berlin`) or a Windows zone name. */
export function resolveZoneName(tzid: string): string | null {
  const name = tzid.trim().replace(/^"|"$/g, "");
  if (!name || name.length > 200) return null;
  if (UTC_ZONES.has(name.toUpperCase()) || name.toUpperCase() === "ETC/UTC") return "UTC";
  const windows = WINDOWS_ZONES[name];
  if (windows) return windows;
  // Only names shaped like Area/Location count: engines also accept bare
  // abbreviations such as "EST", which files use loosely.
  const segments = name.split("/").filter(Boolean);
  for (let take = Math.min(3, segments.length); take >= 2; take--) {
    const candidate = segments.slice(-take).join("/");
    // The name is kept as written: engines rename some zones to older aliases.
    const zone =
      /^[A-Za-z_+-]+(?:\/[A-Za-z0-9_+-]+){1,2}$/.test(candidate) && isValidZone(candidate)
        ? candidate
        : null;
    if (zone) return zone;
  }
  return null;
}
