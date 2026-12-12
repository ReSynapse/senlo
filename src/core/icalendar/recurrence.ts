/** RRULE parsing, serialisation and bounded expansion (RFC 5545 §3.3.10).
 *
 * Expansion works on the series' own wall clock, so "every Monday at 09:00"
 * stays at 09:00 across clock changes, and only converts the occurrences near
 * the requested window to instants. Sub-daily frequencies, BYWEEKNO and
 * BYHOUR/BYMINUTE/BYSECOND are refused as `unsupported_rule`. */

import { IcsError } from "./errors.ts";
import {
  DAY_SECONDS,
  type IcsTime,
  civilFromDays,
  civilToEpoch,
  civilToInstant,
  daysFromCivil,
  daysInMonth,
  daysInYear,
  epochToCivil,
  formatCivil,
  formatCivilDate,
  formatIcsTime,
  icsTimeToInstant,
  instantToCivil,
  parseBasicTime,
  parseCivil,
  weekdayOfDays,
} from "./time.ts";

export const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
export type IcsWeekday = (typeof WEEKDAYS)[number];
export type IcsFrequency = "daily" | "weekly" | "monthly" | "yearly";

export interface IcsRecurrenceRule {
  freq: IcsFrequency;
  /** Every `interval` days, weeks, months or years; at least 1. */
  interval: number;
  count?: number;
  /** Last possible occurrence, inclusive. A date, a UTC time or a wall clock. */
  until?: IcsTime;
  /** `nth` picks the nth (or, negative, nth-last) such weekday of the month or year. */
  byDay?: { day: IcsWeekday; nth?: number }[];
  byMonthDay?: number[];
  byMonth?: number[];
  byYearDay?: number[];
  bySetPos?: number[];
  weekStart?: IcsWeekday;
}

const MAX_RULE_LENGTH = 1000;
const MAX_LIST = 400;

function integers(value: string, min: number, max: number, allowZero = false) {
  const parts = value.split(",");
  if (parts.length > MAX_LIST) throw new IcsError("invalid_rule", "Recurrence rule is too long.");
  return parts.map((part) => {
    if (!/^[+-]?\d{1,4}$/.test(part))
      throw new IcsError("invalid_rule", "Unreadable recurrence rule.");
    const number = Number(part);
    if (number < min || number > max || (!allowZero && number === 0))
      throw new IcsError("invalid_rule", "Recurrence rule value is out of range.");
    return number;
  });
}

/** Parses an RRULE value such as `FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10`. */
export function parseRecurrenceRule(value: string): IcsRecurrenceRule {
  const text = value.trim().replace(/^RRULE:/i, "");
  if (!text || text.length > MAX_RULE_LENGTH)
    throw new IcsError("invalid_rule", "Unreadable recurrence rule.");
  const parts = new Map<string, string>();
  for (const part of text.split(";")) {
    if (!part) continue;
    const split = part.indexOf("=");
    if (split < 1) throw new IcsError("invalid_rule", "Unreadable recurrence rule.");
    parts.set(part.slice(0, split).toUpperCase(), part.slice(split + 1).toUpperCase());
  }
  const freq = parts.get("FREQ");
  if (!freq) throw new IcsError("invalid_rule", "Recurrence rule has no frequency.");
  if (freq === "SECONDLY" || freq === "MINUTELY" || freq === "HOURLY")
    throw new IcsError("unsupported_rule", "Repeating more often than daily is not supported.");
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY")
    throw new IcsError("invalid_rule", "Unknown recurrence frequency.");
  for (const part of ["BYWEEKNO", "BYHOUR", "BYMINUTE", "BYSECOND"])
    if (parts.has(part))
      throw new IcsError("unsupported_rule", "This recurrence rule is not supported.");
  const rule: IcsRecurrenceRule = {
    freq: freq.toLowerCase() as IcsFrequency,
    interval: 1,
  };
  const interval = parts.get("INTERVAL");
  if (interval !== undefined) {
    if (!/^\d{1,5}$/.test(interval) || Number(interval) < 1)
      throw new IcsError("invalid_rule", "Recurrence interval is out of range.");
    rule.interval = Number(interval);
  }
  const count = parts.get("COUNT");
  if (count !== undefined) {
    if (!/^\d{1,7}$/.test(count) || Number(count) < 1)
      throw new IcsError("invalid_rule", "Recurrence count is out of range.");
    rule.count = Number(count);
  }
  const until = parts.get("UNTIL");
  if (until !== undefined) {
    if (rule.count !== undefined)
      throw new IcsError("invalid_rule", "A recurrence rule has a count or an end date, not both.");
    const parsed = parseBasicTime(until);
    rule.until =
      parsed.kind === "date"
        ? parsed
        : parsed.kind === "utc"
          ? { kind: "utc", local: parsed.local }
          : { kind: "floating", local: parsed.local };
  }
  const byDay = parts.get("BYDAY");
  if (byDay !== undefined) {
    const days = byDay.split(",");
    if (days.length > MAX_LIST) throw new IcsError("invalid_rule", "Recurrence rule is too long.");
    rule.byDay = days.map((part) => {
      const match = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/.exec(part);
      if (!match) throw new IcsError("invalid_rule", "Unreadable recurrence weekday.");
      const nth = match[1] === undefined ? undefined : Number(match[1]);
      if (nth !== undefined && (nth === 0 || Math.abs(nth) > 53))
        throw new IcsError("invalid_rule", "Recurrence weekday is out of range.");
      if (nth !== undefined && rule.freq !== "monthly" && rule.freq !== "yearly")
        throw new IcsError("invalid_rule", "Only monthly and yearly rules number their weekdays.");
      return nth === undefined
        ? { day: match[2] as IcsWeekday }
        : { day: match[2] as IcsWeekday, nth };
    });
  }
  const byMonthDay = parts.get("BYMONTHDAY");
  if (byMonthDay !== undefined) rule.byMonthDay = integers(byMonthDay, -31, 31);
  const byMonth = parts.get("BYMONTH");
  if (byMonth !== undefined) rule.byMonth = integers(byMonth, 1, 12);
  const byYearDay = parts.get("BYYEARDAY");
  if (byYearDay !== undefined) {
    if (rule.freq !== "yearly")
      throw new IcsError("unsupported_rule", "This recurrence rule is not supported.");
    rule.byYearDay = integers(byYearDay, -366, 366);
  }
  const bySetPos = parts.get("BYSETPOS");
  if (bySetPos !== undefined) rule.bySetPos = integers(bySetPos, -366, 366);
  const weekStart = parts.get("WKST");
  if (weekStart !== undefined) {
    if (!WEEKDAYS.includes(weekStart as IcsWeekday))
      throw new IcsError("invalid_rule", "Unreadable week start.");
    rule.weekStart = weekStart as IcsWeekday;
  }
  return rule;
}

/** The RRULE value for a rule, without the `RRULE:` name. */
export function serializeRecurrenceRule(rule: IcsRecurrenceRule) {
  const parts = [`FREQ=${rule.freq.toUpperCase()}`];
  if (rule.interval > 1) parts.push(`INTERVAL=${rule.interval}`);
  if (rule.count !== undefined) parts.push(`COUNT=${rule.count}`);
  else if (rule.until) parts.push(`UNTIL=${formatIcsTime(rule.until)}`);
  if (rule.byMonth?.length) parts.push(`BYMONTH=${rule.byMonth.join(",")}`);
  if (rule.byYearDay?.length) parts.push(`BYYEARDAY=${rule.byYearDay.join(",")}`);
  if (rule.byMonthDay?.length) parts.push(`BYMONTHDAY=${rule.byMonthDay.join(",")}`);
  if (rule.byDay?.length)
    parts.push(`BYDAY=${rule.byDay.map(({ day, nth }) => `${nth ?? ""}${day}`).join(",")}`);
  if (rule.bySetPos?.length) parts.push(`BYSETPOS=${rule.bySetPos.join(",")}`);
  if (rule.weekStart && rule.weekStart !== "MO") parts.push(`WKST=${rule.weekStart}`);
  return parts.join(";");
}

export interface IcsSeries {
  start: IcsTime;
  rule?: IcsRecurrenceRule;
  /** Extra occurrences. */
  rdates?: IcsTime[];
  /** Occurrences removed from the series. */
  exdates?: IcsTime[];
}

export interface IcsExpandOptions {
  /** Keep occurrences starting at or after this instant (ms). */
  after?: number;
  /** Keep occurrences starting before this instant (ms). */
  before?: number;
  /** Most occurrences to return; default 1,000, at most 10,000. */
  limit?: number;
  /** Zone for floating times and all-day dates; default UTC. */
  zone?: string;
}

export interface IcsOccurrence {
  start: IcsTime;
  /** Start instant in ms. */
  instant: number;
  /** The originally scheduled start in basic format: a stable identity for
   * this occurrence and its RECURRENCE-ID value. */
  key: string;
}

export interface IcsExpansion {
  occurrences: IcsOccurrence[];
  /** True when the limit or the work bound stopped expansion early. */
  truncated: boolean;
}

const MAX_PERIODS = 60_000;
const DAY_MS = DAY_SECONDS * 1000;

function nthWeekdayOffsets(
  first: number,
  length: number,
  weekday: number,
  nth: number | undefined,
) {
  // Days (as offsets from `first`) that fall on `weekday` within `length` days.
  const lead = (weekday - weekdayOfDays(first) + 7) % 7;
  const all: number[] = [];
  for (let offset = lead; offset < length; offset += 7) all.push(first + offset);
  if (nth === undefined) return all;
  const picked = nth > 0 ? all[nth - 1] : all[all.length + nth];
  return picked === undefined ? [] : [picked];
}

function monthDays(year: number, month: number, monthDay: number) {
  const length = daysInMonth(year, month);
  const day = monthDay > 0 ? monthDay : length + monthDay + 1;
  return day >= 1 && day <= length ? [daysFromCivil(year, month, day)] : [];
}

/** Candidate days (days since the epoch) one period of the rule produces. */
function periodDays(
  rule: IcsRecurrenceRule,
  index: number,
  start: { year: number; month: number; day: number; days: number },
) {
  const weekdays = rule.byDay?.map(({ day, nth }) => ({ weekday: WEEKDAYS.indexOf(day), nth }));
  const onWeekday = (days: number) =>
    !weekdays || weekdays.some(({ weekday }) => weekday === weekdayOfDays(days));
  const inMonth = (days: number) =>
    !rule.byMonth || rule.byMonth.includes(civilFromDays(days).month);
  const onMonthDay = (days: number) => {
    if (!rule.byMonthDay) return true;
    const { year, month, day } = civilFromDays(days);
    const length = daysInMonth(year, month);
    return rule.byMonthDay.some((value) => (value > 0 ? value : length + value + 1) === day);
  };
  let days: number[];
  if (rule.freq === "daily") {
    const day = start.days + index * rule.interval;
    days = inMonth(day) && onMonthDay(day) && onWeekday(day) ? [day] : [];
  } else if (rule.freq === "weekly") {
    const weekStart = WEEKDAYS.indexOf(rule.weekStart ?? "MO");
    const first =
      start.days - ((weekdayOfDays(start.days) - weekStart + 7) % 7) + index * rule.interval * 7;
    const picked = weekdays?.map(({ weekday }) => weekday) ?? [weekdayOfDays(start.days)];
    days = picked.map((weekday) => first + ((weekday - weekStart + 7) % 7)).filter(inMonth);
  } else if (rule.freq === "monthly") {
    const months = start.year * 12 + (start.month - 1) + index * rule.interval;
    const year = Math.floor(months / 12);
    const month = (months % 12) + 1;
    if (rule.byMonth && !rule.byMonth.includes(month)) return [];
    const first = daysFromCivil(year, month, 1);
    const length = daysInMonth(year, month);
    if (rule.byMonthDay)
      days = rule.byMonthDay.flatMap((value) => monthDays(year, month, value)).filter(onWeekday);
    else if (weekdays)
      days = weekdays.flatMap(({ weekday, nth }) => nthWeekdayOffsets(first, length, weekday, nth));
    else days = monthDays(year, month, start.day);
  } else {
    const year = start.year + index * rule.interval;
    const first = daysFromCivil(year, 1, 1);
    const length = daysInYear(year);
    if (rule.byYearDay) {
      days = rule.byYearDay
        .map((value) => (value > 0 ? value : length + value + 1))
        .filter((value) => value >= 1 && value <= length)
        .map((value) => first + value - 1)
        .filter((day) => inMonth(day) && onMonthDay(day) && onWeekday(day));
    } else if (rule.byMonthDay) {
      const months = rule.byMonth ?? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
      days = months
        .flatMap((month) => rule.byMonthDay!.flatMap((value) => monthDays(year, month, value)))
        .filter(onWeekday);
    } else if (weekdays) {
      days = rule.byMonth
        ? rule.byMonth.flatMap((month) =>
            weekdays.flatMap(({ weekday, nth }) =>
              nthWeekdayOffsets(
                daysFromCivil(year, month, 1),
                daysInMonth(year, month),
                weekday,
                nth,
              ),
            ),
          )
        : weekdays.flatMap(({ weekday, nth }) => nthWeekdayOffsets(first, length, weekday, nth));
    } else {
      days = (rule.byMonth ?? [start.month]).flatMap((month) => monthDays(year, month, start.day));
    }
  }
  days = [...new Set(days)].sort((a, b) => a - b);
  if (rule.bySetPos?.length) {
    const picked = rule.bySetPos
      .map((position) => (position > 0 ? days[position - 1] : days[days.length + position]))
      .filter((day): day is number => day !== undefined);
    days = [...new Set(picked)].sort((a, b) => a - b);
  }
  return days;
}

/** How many whole periods can be skipped before `day` without missing a candidate. */
function periodsBefore(
  rule: IcsRecurrenceRule,
  start: { year: number; month: number; days: number },
  day: number,
) {
  if (day <= start.days) return 0;
  let periods: number;
  if (rule.freq === "daily") periods = (day - start.days) / rule.interval;
  else if (rule.freq === "weekly") periods = (day - start.days) / (7 * rule.interval);
  else {
    const civil = civilFromDays(day);
    periods =
      rule.freq === "monthly"
        ? ((civil.year - start.year) * 12 + civil.month - start.month) / rule.interval
        : (civil.year - start.year) / rule.interval;
  }
  return Math.max(0, Math.floor(periods) - 1);
}

/** The occurrences of a series within a window, in start order.
 *
 * DTSTART is always the first occurrence. COUNT counts occurrences before
 * EXDATE removes any. A wall clock skipped by a clock change moves past the
 * gap; a repeated one takes its first occurrence. */
export function expandOccurrences(series: IcsSeries, options: IcsExpandOptions = {}): IcsExpansion {
  const zone = options.zone ?? "UTC";
  const limit = Math.min(Math.max(options.limit ?? 1000, 1), 10_000);
  const after = options.after ?? Number.NEGATIVE_INFINITY;
  const before = options.before ?? Number.POSITIVE_INFINITY;
  const start = series.start;
  const isDate = start.kind === "date";
  const startCivil = parseCivil(isDate ? start.date : start.local);
  const startDays = daysFromCivil(startCivil.year, startCivil.month, startCivil.day);
  const seconds = startCivil.hour * 3600 + startCivil.minute * 60 + startCivil.second;
  const startPoint = {
    year: startCivil.year,
    month: startCivil.month,
    day: startCivil.day,
    days: startDays,
  };

  const timeAt = (days: number): IcsTime => {
    const date = formatCivilDate(civilFromDays(days));
    if (start.kind === "date") return { kind: "date", date };
    const local = `${date}T${formatCivil(startCivil).slice(11)}`;
    return start.kind === "zoned"
      ? { kind: "zoned", local, zone: start.zone }
      : { kind: start.kind, local };
  };
  const found = new Map<string, IcsOccurrence>();
  let truncated = false;
  const keep = (time: IcsTime) => {
    const instant = icsTimeToInstant(time, zone);
    if (instant < after || instant >= before) return;
    const key = formatIcsTime(time);
    if (!found.has(key)) found.set(key, { start: time, instant, key });
  };
  // Window bounds as day numbers, widened by two days to cover any zone.
  const firstDay = Number.isFinite(after)
    ? Math.floor(after / DAY_MS) - 2
    : Number.NEGATIVE_INFINITY;
  const lastDay = Number.isFinite(before)
    ? Math.floor(before / DAY_MS) + 2
    : Number.POSITIVE_INFINITY;

  const rule = series.rule;
  if (!rule) keep(start);
  else {
    // The last allowed local moment, as seconds from the epoch on the wall clock.
    let untilLocal = Number.POSITIVE_INFINITY;
    if (rule.until) {
      if (rule.until.kind === "date")
        untilLocal = civilToEpoch(parseCivil(rule.until.date)) / 1000 + DAY_SECONDS - 1;
      else if (rule.until.kind === "utc" && !isDate && start.kind !== "utc") {
        const instant = civilToEpoch(parseCivil(rule.until.local));
        const wallZone = start.kind === "zoned" ? start.zone : zone;
        untilLocal = civilToEpoch(instantToCivil(instant, wallZone)) / 1000;
      } else untilLocal = civilToEpoch(parseCivil(rule.until.local)) / 1000;
      // An all-day series compares by date, whatever time UNTIL carries.
      if (isDate) untilLocal = Math.floor(untilLocal / DAY_SECONDS) * DAY_SECONDS + DAY_SECONDS - 1;
    }
    const localSeconds = (days: number) => days * DAY_SECONDS + seconds;
    let count = 0;
    const emit = (days: number) => {
      // False ends the series.
      if (localSeconds(days) > untilLocal) return false;
      if (rule.count !== undefined && count >= rule.count) return false;
      count++;
      if (days >= firstDay && days <= lastDay) {
        if (found.size >= limit) {
          truncated = true;
          return false;
        }
        keep(timeAt(days));
      }
      return true;
    };
    let open = emit(startDays);
    // Without COUNT nothing before the window matters, so skip ahead.
    let index =
      rule.count === undefined && Number.isFinite(firstDay)
        ? periodsBefore(rule, startPoint, firstDay)
        : 0;
    let periods = 0;
    while (open) {
      if (++periods > MAX_PERIODS) {
        truncated = true;
        break;
      }
      const days = periodDays(rule, index++, startPoint);
      for (const day of days) {
        if (day <= startDays) continue;
        // Later occurrences cannot be returned, so they need no counting either.
        if (day > lastDay || !emit(day)) {
          open = false;
          break;
        }
      }
      // Stop once whole periods start beyond the window or the end date.
      const next = periodFloor(rule, index, startPoint);
      if (next > lastDay || localSeconds(next) > untilLocal) open = false;
      if (next > daysFromCivil(9999, 12, 31)) open = false;
    }
  }
  for (const extra of (series.rdates ?? []).slice(0, limit)) {
    const time = normalise(extra, start);
    if (time) keep(time);
  }
  for (const removed of series.exdates ?? []) {
    const time = normalise(removed, start);
    if (!time) continue;
    found.delete(formatIcsTime(time));
    if (time.kind !== "date") {
      // An EXDATE may name the same instant in another zone or in UTC.
      const instant = icsTimeToInstant(time, zone);
      for (const [key, occurrence] of found) if (occurrence.instant === instant) found.delete(key);
    }
  }
  const occurrences = [...found.values()].sort(
    (a, b) => a.instant - b.instant || (a.key < b.key ? -1 : 1),
  );
  if (occurrences.length > limit) {
    truncated = true;
    occurrences.length = limit;
  }
  return { occurrences, truncated };
}

/** The earliest day a period can produce, for deciding when to stop. */
function periodFloor(
  rule: IcsRecurrenceRule,
  index: number,
  start: { year: number; month: number; days: number },
) {
  if (rule.freq === "daily") return start.days + index * rule.interval;
  if (rule.freq === "weekly") return start.days - 6 + index * rule.interval * 7;
  if (rule.freq === "monthly") {
    const months = start.year * 12 + (start.month - 1) + index * rule.interval;
    return daysFromCivil(Math.floor(months / 12), (months % 12) + 1, 1);
  }
  return daysFromCivil(start.year + index * rule.interval, 1, 1);
}

/** RDATE and EXDATE values take the series' own value type: an all-day series
 * compares dates, a timed one compares times in the series' zone. */
function normalise(time: IcsTime, start: IcsTime): IcsTime | null {
  if (start.kind === "date")
    return { kind: "date", date: time.kind === "date" ? time.date : time.local.slice(0, 10) };
  if (time.kind === "date") return null;
  if (time.kind === "floating" && start.kind === "zoned")
    return { kind: "zoned", local: time.local, zone: start.zone };
  if (time.kind === "utc" && start.kind === "zoned") {
    const instant = civilToEpoch(parseCivil(time.local));
    return {
      kind: "zoned",
      local: formatCivil(instantToCivil(instant, start.zone)),
      zone: start.zone,
    };
  }
  if (time.kind === "zoned" && start.kind === "zoned" && time.zone !== start.zone) {
    const instant = civilToInstant(parseCivil(time.local), time.zone);
    return {
      kind: "zoned",
      local: formatCivil(instantToCivil(instant, start.zone)),
      zone: start.zone,
    };
  }
  if (time.kind === "zoned" && start.kind === "utc") {
    const instant = civilToInstant(parseCivil(time.local), time.zone);
    return { kind: "utc", local: formatCivil(epochToCivil(instant)) };
  }
  return time;
}
