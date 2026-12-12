import type { AutoReplyClock } from "../../core/models/mailbox-settings.ts";
import { Temporal } from "./temporal.ts";

/** Picked dates to instants and back; callers load Temporal first (`withTemporal`). */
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
