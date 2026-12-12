/** iCalendar (RFC 5545) for senlo: read and write events, and expand
 * recurrence rules. Platform-free and free of Temporal, so the Worker, the
 * inbox and the native app can all import it.
 *
 * - `parseCalendar(text)` reads untrusted `.ics` text into `IcsCalendar`.
 * - `serializeCalendar({ method, events })` writes text other clients accept.
 * - `expandOccurrences(series, window)` lists a series' occurrences.
 * - `icsTimeToInstant` / `instantToIcsTime` convert between values and instants.
 *
 * Every failure is an `IcsError` with a `code`; messages never quote input. */

export { IcsError, type IcsErrorCode } from "./errors.ts";
export type {
  IcsAlarm,
  IcsAlarmTrigger,
  IcsAttendee,
  IcsAttendeeRole,
  IcsCalendar,
  IcsEvent,
  IcsEventInput,
  IcsEventNote,
  IcsOrganizer,
  IcsParticipation,
  IcsSkipReason,
} from "./model.ts";
export { type IcsParseOptions, parseCalendar, parseIcsDuration } from "./parse.ts";
export {
  type IcsExpandOptions,
  type IcsExpansion,
  type IcsFrequency,
  type IcsOccurrence,
  type IcsRecurrenceRule,
  type IcsSeries,
  type IcsWeekday,
  WEEKDAYS,
  expandOccurrences,
  parseRecurrenceRule,
  serializeRecurrenceRule,
} from "./recurrence.ts";
export { type IcsCalendarInput, type IcsSerializeOptions, serializeCalendar } from "./serialize.ts";
export {
  type IcsTime,
  canonicalZone,
  civilToInstant,
  formatCivil,
  formatIcsTime,
  icsTimeToInstant,
  instantToCivil,
  instantToIcsTime,
  isValidZone,
  parseBasicTime,
  parseCivil,
  resolveZoneName,
  zoneOffsetMs,
} from "./time.ts";
export {
  type EventSeries,
  type SeriesOccurrence,
  MAX_SERIES_EXCEPTIONS,
  occurrencesBefore,
  ruleFrom,
  ruleUntil,
  seriesEnd,
  seriesOccurrence,
  seriesOccurrences,
  seriesStart,
  shiftKeys,
  splitExceptions,
  wallShift,
} from "./series.ts";
