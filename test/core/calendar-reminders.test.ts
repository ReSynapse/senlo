import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isAllDayEvent,
  normalizeReminders,
  reminderInstantIso,
  reminderLabel,
} from "../../src/core/calendar-reminders.ts";

const timed = (start: string, end: string, timezone = "Europe/Brussels") => ({
  start,
  end,
  timezone,
});

test("minute and hour reminders are elapsed time before the start", () => {
  const event = timed("2026-11-03T09:00:00.000Z", "2026-11-03T10:00:00.000Z");
  assert.equal(reminderInstantIso(event, 0), "2026-11-03T09:00:00.000Z");
  assert.equal(reminderInstantIso(event, 5), "2026-11-03T08:55:00.000Z");
  assert.equal(reminderInstantIso(event, 60), "2026-11-03T08:00:00.000Z");
  assert.equal(reminderInstantIso(event, 1440), "2026-11-02T09:00:00.000Z");
});

test("a day-before reminder keeps the clock time across both clock changes", () => {
  // Brussels leaves summer time on 2026-10-25: 10:00 that day is 09:00Z, the day before 08:00Z.
  assert.equal(
    reminderInstantIso(timed("2026-10-25T09:00:00.000Z", "2026-10-25T10:00:00.000Z"), 1440),
    "2026-10-24T08:00:00.000Z",
  );
  // It enters summer time on 2026-03-29: 10:00 that day is 08:00Z, the day before 09:00Z.
  assert.equal(
    reminderInstantIso(timed("2026-03-29T08:00:00.000Z", "2026-03-29T09:00:00.000Z"), 1440),
    "2026-03-28T09:00:00.000Z",
  );
  // An hour before stays elapsed time even when the clock repeats that hour.
  assert.equal(
    reminderInstantIso(timed("2026-10-25T01:30:00.000Z", "2026-10-25T02:30:00.000Z"), 60),
    "2026-10-25T00:30:00.000Z",
  );
});

test("all-day events count from 09:00 on their first day in their own zone", () => {
  const event = timed("2026-11-02T23:00:00.000Z", "2026-11-03T23:00:00.000Z");
  assert.equal(isAllDayEvent(event), true);
  assert.equal(reminderInstantIso(event, 0), "2026-11-03T08:00:00.000Z");
  assert.equal(reminderInstantIso(event, 30), "2026-11-03T07:30:00.000Z");
  assert.equal(reminderInstantIso(event, 1440), "2026-11-02T08:00:00.000Z");
  // The same instants are not all-day in another zone.
  assert.equal(isAllDayEvent({ ...event, timezone: "America/New_York" }), false);
  // New York all-day on the day its clocks go back: 09:00 local is 14:00Z, the day before 13:00Z.
  const newYork = timed("2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z", "America/New_York");
  assert.equal(isAllDayEvent(newYork), true);
  assert.equal(reminderInstantIso(newYork, 0), "2026-11-01T14:00:00.000Z");
  assert.equal(reminderInstantIso(newYork, 1440), "2026-10-31T13:00:00.000Z");
});

test("offsets are limited to the offered ones, sorted and unique", () => {
  assert.deepEqual(normalizeReminders([60, 10, 10, 7, 0, -5]), [0, 10, 60]);
  assert.deepEqual(normalizeReminders([1440, 60, 30, 10, 5, 0]), [0, 5, 10, 30, 60]);
  assert.equal(reminderLabel(0), "At start");
  assert.equal(reminderLabel(10), "10 minutes before");
  assert.equal(reminderLabel(60), "1 hour before");
  assert.equal(reminderLabel(1440), "1 day before");
  // An unknown zone falls back to UTC instead of throwing in the sweep.
  assert.equal(
    reminderInstantIso(
      timed("2026-11-03T09:00:00.000Z", "2026-11-03T10:00:00.000Z", "No/Zone"),
      10,
    ),
    "2026-11-03T08:50:00.000Z",
  );
});
