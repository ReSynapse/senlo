import { Temporal } from "@js-temporal/polyfill";
import type { AutoReplyClock } from "../../../../../src/core/models/mailbox-settings.ts";

/** Picked dates to instants and back, as web's `autoReplyClock` does. */
export const autoReplyClock: AutoReplyClock = {
  timezone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  startOfDay: (date, timezone) =>
    Temporal.PlainDate.from(date).toZonedDateTime(timezone).epochMilliseconds,
  dateOf: (instant, timezone) =>
    Temporal.Instant.fromEpochMilliseconds(instant)
      .toZonedDateTimeISO(timezone)
      .toPlainDate()
      .toString(),
  nextDay: (date) => Temporal.PlainDate.from(date).add({ days: 1 }).toString(),
};

/** "Mon, 3 Nov 2025" for a picked `YYYY-MM-DD`; the date itself when it cannot be read. */
export function dayLabel(date: string) {
  try {
    return new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, {
      timeZone: "UTC",
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  } catch {
    return date;
  }
}
