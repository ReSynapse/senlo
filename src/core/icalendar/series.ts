/** A repeating senlo event: its first occurrence as instants in a zone, an
 * RRULE and the occurrences removed from it. Occurrences keep the series'
 * wall-clock start and wall-clock length, so a 09:00 meeting stays at 09:00 and
 * an all-day event stays midnight to midnight across clock changes. */

import { expandOccurrences, parseRecurrenceRule, serializeRecurrenceRule } from "./recurrence.ts";
import {
  type IcsTime,
  civilToEpoch,
  civilToInstant,
  epochToCivil,
  formatCivil,
  formatIcsTime,
  instantToCivil,
  instantToIcsTime,
  parseBasicTime,
  parseCivil,
} from "./time.ts";

export interface EventSeries {
  /** ISO 8601 instants of the first occurrence. */
  start: string;
  end: string;
  timezone: string;
  /** RRULE value. */
  rule: string;
  /** Comma-separated occurrence keys removed from the series. */
  exdates?: string;
}

export interface SeriesOccurrence {
  /** The scheduled start in basic format (`20261109T090000`). */
  key: string;
  start: string;
  end: string;
}

export const MAX_SERIES_EXCEPTIONS = 1000;

export function seriesStart(series: Pick<EventSeries, "start" | "timezone">): IcsTime {
  return instantToIcsTime(Date.parse(series.start), series.timezone);
}

/** Wall-clock milliseconds between the first occurrence's start and end. */
function wallLength(series: Pick<EventSeries, "start" | "end" | "timezone">) {
  return (
    civilToEpoch(instantToCivil(Date.parse(series.end), series.timezone)) -
    civilToEpoch(instantToCivil(Date.parse(series.start), series.timezone))
  );
}

export function splitExceptions(value: string | undefined) {
  return value ? value.split(",").filter(Boolean) : [];
}

function keyTime(key: string, zone: string): IcsTime | null {
  try {
    const parsed = parseBasicTime(key);
    if (parsed.kind === "date") return null;
    return parsed.kind === "utc"
      ? { kind: "utc", local: parsed.local }
      : { kind: "zoned", local: parsed.local, zone };
  } catch {
    return null;
  }
}

function occurrenceAt(series: EventSeries, start: IcsTime, instant: number, length: number) {
  const local = start.kind === "date" ? `${start.date}T00:00:00` : start.local;
  const endLocal = epochToCivil(civilToEpoch(parseCivil(local)) + length);
  return {
    key: formatIcsTime(start),
    start: new Date(instant).toISOString(),
    end: new Date(civilToInstant(endLocal, series.timezone)).toISOString(),
  };
}

/** Occurrences whose start is in `[after, before)`, in order. `after` and
 * `before` are instants in ms; omit either for an open side. */
export function seriesOccurrences(
  series: EventSeries,
  window: { after?: number; before?: number; limit?: number; includeRemoved?: boolean } = {},
): { occurrences: SeriesOccurrence[]; truncated: boolean } {
  const start = seriesStart(series);
  const length = wallLength(series);
  const { occurrences, truncated } = expandOccurrences(
    {
      start,
      rule: parseRecurrenceRule(series.rule),
      exdates: window.includeRemoved
        ? []
        : splitExceptions(series.exdates).flatMap((key) => keyTime(key, series.timezone) ?? []),
    },
    { after: window.after, before: window.before, limit: window.limit, zone: series.timezone },
  );
  return {
    occurrences: occurrences.map((occurrence) =>
      occurrenceAt(series, occurrence.start, occurrence.instant, length),
    ),
    truncated,
  };
}

/** The occurrence a key names, or null when the series has no such occurrence
 * or it was removed. */
export function seriesOccurrence(series: EventSeries, key: string): SeriesOccurrence | null {
  const time = keyTime(key, series.timezone);
  if (!time || formatIcsTime(time) !== key) return null;
  const instant = civilToInstant(
    parseCivil((time as { local: string }).local),
    time.kind === "utc" ? "UTC" : series.timezone,
  );
  const { occurrences } = seriesOccurrences(series, {
    after: instant,
    before: instant + 1,
    limit: 2,
  });
  return occurrences.find((occurrence) => occurrence.key === key) ?? null;
}

/** When the last occurrence ends, or null for a series without an end (or one
 * too long to enumerate, which is treated as endless). */
export function seriesEnd(series: EventSeries): string | null {
  const rule = parseRecurrenceRule(series.rule);
  if (rule.count === undefined && !rule.until) return null;
  const { occurrences, truncated } = seriesOccurrences(series, {
    limit: 10_000,
    includeRemoved: true,
  });
  return truncated ? null : (occurrences.at(-1)?.end ?? series.end);
}

/** How many occurrences are scheduled before an instant, removed ones included. */
export function occurrencesBefore(series: EventSeries, instant: number) {
  return seriesOccurrences(series, { before: instant, limit: 10_000, includeRemoved: true })
    .occurrences.length;
}

/** The rule for the part of a series before `instant`: no COUNT, ending just before it. */
export function ruleUntil(rule: string, instant: number) {
  const parsed = parseRecurrenceRule(rule);
  delete parsed.count;
  parsed.until = { kind: "utc", local: formatCivil(epochToCivil(instant - 1000)) };
  return serializeRecurrenceRule(parsed);
}

/** The rule for the part of a series from `instant` on: COUNT is reduced by
 * the occurrences already past; null when none remain. */
export function ruleFrom(series: EventSeries, instant: number) {
  const parsed = parseRecurrenceRule(series.rule);
  if (parsed.count === undefined) return series.rule;
  const remaining = parsed.count - occurrencesBefore(series, instant);
  if (remaining < 1) return null;
  parsed.count = remaining;
  return serializeRecurrenceRule(parsed);
}

/** Occurrence keys moved by a wall-clock shift of the series start, so removed
 * and edited occurrences follow the series when its time changes. */
export function shiftKeys(keys: string[], wallMs: number) {
  if (!wallMs) return keys;
  return keys.flatMap((key) => {
    try {
      const parsed = parseBasicTime(key);
      if (parsed.kind === "date") return [];
      const local = formatCivil(epochToCivil(civilToEpoch(parseCivil(parsed.local)) + wallMs));
      return [
        formatIcsTime(parsed.kind === "utc" ? { kind: "utc", local } : { kind: "floating", local }),
      ];
    } catch {
      return [];
    }
  });
}

/** Wall-clock milliseconds between two instants read in a zone. */
export function wallShift(from: string, to: string, timezone: string) {
  return (
    civilToEpoch(instantToCivil(Date.parse(to), timezone)) -
    civilToEpoch(instantToCivil(Date.parse(from), timezone))
  );
}
