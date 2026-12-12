import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { calendarEvent, calendarEventReminder } from "../../src/worker/db/schema/index.ts";
import { exportCalendar, importCalendar } from "../../src/core/contracts/calendars.ts";
import { eventPage } from "../../src/core/contracts/mail.ts";
import { planCalendarImport } from "../../src/core/calendar-transfer.ts";
import { parseCalendar } from "../../src/core/icalendar/index.ts";

// A Google-shaped file: one timed event with a reminder, a weekly series with a
// removed and an edited occurrence, an all-day event and a cancelled one.
const FILE = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Google Inc//Google Calendar 70.9054//EN",
  "X-WR-TIMEZONE:Europe/Brussels",
  "BEGIN:VEVENT",
  "UID:single-1@google.com",
  "DTSTART;TZID=Europe/Brussels:20270112T100000",
  "DTEND;TZID=Europe/Brussels:20270112T110000",
  "SUMMARY:Dentist",
  "LOCATION:Main street 1",
  "ATTENDEE;CN=Ada:mailto:ada@example.test",
  "BEGIN:VALARM",
  "ACTION:DISPLAY",
  "TRIGGER:-PT30M",
  "END:VALARM",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:series-1@google.com",
  "DTSTART;TZID=Europe/Brussels:20270104T090000",
  "DTEND;TZID=Europe/Brussels:20270104T093000",
  "RRULE:FREQ=WEEKLY;COUNT=4",
  "EXDATE;TZID=Europe/Brussels:20270111T090000",
  "SUMMARY:Stand-up",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:series-1@google.com",
  "RECURRENCE-ID;TZID=Europe/Brussels:20270118T090000",
  "DTSTART;TZID=Europe/Brussels:20270118T140000",
  "DTEND;TZID=Europe/Brussels:20270118T143000",
  "SUMMARY:Stand-up (afternoon)",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:allday-1@google.com",
  "DTSTART;VALUE=DATE:20270120",
  "DTEND;VALUE=DATE:20270122",
  "SUMMARY:Conference",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:cancelled-1@google.com",
  "DTSTART:20270125T100000Z",
  "DTEND:20270125T110000Z",
  "STATUS:CANCELLED",
  "SUMMARY:Dropped",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");
const january = "start=2027-01-01T00:00:00Z&end=2027-02-01T00:00:00Z";

async function setup() {
  const t = await createTestApp();
  const owner = await t.signUp("transfer-owner@example.test");
  const db = createDb(t.env.DB);
  const call = (path: string, method = "GET", body?: unknown, cookie = owner.cookie) =>
    t.request(path, {
      cookie,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const bring = async (
    id: string,
    extra: Record<string, unknown> = {},
    cookie = owner.cookie,
    ics = FILE,
  ) => {
    const response = await call(
      `/api/calendars/${id}/import`,
      "POST",
      { ics, zone: "Europe/Brussels", ...extra },
      cookie,
    );
    assert.equal(response.status, 200, await response.clone().text());
    return importCalendar.response.parse(await response.json());
  };
  const events = async (query = january, cookie = owner.cookie) =>
    eventPage.parse(await (await call(`/api/events?${query}`, "GET", undefined, cookie)).json())
      .events;
  return { t, db, owner, call, bring, events };
}

test("the planner reads a file into events, counting what it leaves out", () => {
  const plan = planCalendarImport(FILE, "Europe/Brussels");
  assert.deepEqual(
    plan.events.map((event) => [
      event.title,
      event.recurrence,
      event.removed,
      event.occurrences.length,
    ]),
    [
      ["Dentist", null, [], 0],
      ["Stand-up", "FREQ=WEEKLY;COUNT=4", ["20270111T090000", "20270118T090000"], 1],
      ["Conference", null, [], 0],
    ],
  );
  assert.deepEqual(plan.events[0]?.reminders, [30]);
  assert.equal(plan.events[0]?.attendees, "ada@example.test");
  // All-day: midnight to midnight in the viewer's zone.
  assert.equal(plan.events[2]?.start, "2027-01-19T23:00:00.000Z");
  assert.equal(plan.events[2]?.end, "2027-01-21T23:00:00.000Z");
  assert.deepEqual(plan.skipped, [{ reason: "cancelled", count: 1 }]);
  assert.equal(plan.first, "2027-01-04T08:00:00.000Z");
  assert.throws(() => planCalendarImport("not a calendar", "UTC"));
});

test("review counts without storing; import stores once and a second import adds nothing", async () => {
  const f = await setup();
  try {
    const review = await f.bring("default", { review: true });
    assert.deepEqual(
      [review.events, review.imported, review.duplicates, review.skipped],
      [4, 4, 0, [{ reason: "cancelled", count: 1 }]],
    );
    assert.equal((await f.db.select().from(calendarEvent)).length, 0);

    const done = await f.bring("default");
    assert.deepEqual([done.events, done.imported, done.duplicates], [4, 4, 0]);
    assert.deepEqual(
      (await f.events()).map((event) => [event.title, event.start]),
      [
        ["Stand-up", "2027-01-04T08:00:00.000Z"],
        ["Dentist", "2027-01-12T09:00:00.000Z"],
        ["Stand-up (afternoon)", "2027-01-18T13:00:00.000Z"],
        ["Conference", "2027-01-19T23:00:00.000Z"],
        ["Stand-up", "2027-01-25T08:00:00.000Z"],
      ],
    );
    // No reminders unless the person keeps them; attendees are text, nobody is invited.
    assert.equal((await f.db.select().from(calendarEventReminder)).length, 0);

    const again = await f.bring("default");
    assert.deepEqual([again.events, again.imported, again.duplicates], [4, 0, 4]);
    assert.equal((await f.db.select().from(calendarEvent)).length, 4);
  } finally {
    await f.t.dispose();
  }
});

test("import goes to the chosen calendar, keeps reminders on request and respects ownership", async () => {
  const f = await setup();
  try {
    const id = crypto.randomUUID();
    assert.equal(
      (await f.call("/api/calendars", "POST", { id, name: "Imported", color: "blue" })).status,
      201,
    );
    const done = await f.bring(id, { keepReminders: true });
    assert.equal(done.imported, 4);
    assert.ok((await f.events()).every((event) => event.calendarId === id));
    const reminders = await f.db.select().from(calendarEventReminder);
    assert.deepEqual(
      reminders.map((row) => row.offsetMinutes),
      [30],
    );
    const stranger = await f.t.signUp("transfer-stranger@example.test");
    for (const response of [
      await f.call(
        `/api/calendars/${id}/import`,
        "POST",
        { ics: FILE, zone: "UTC" },
        stranger.cookie,
      ),
      await f.call(`/api/calendars/${id}/export`, "GET", undefined, stranger.cookie),
    ])
      assert.equal(response.status, 404);
    assert.equal((await f.events(january, stranger.cookie)).length, 0);
    assert.equal(
      (await f.call(`/api/calendars/${id}/import`, "POST", { ics: FILE, zone: "UTC" }, "")).status,
      401,
    );
    const garbage = await f.call("/api/calendars/default/import", "POST", {
      ics: "hello",
      zone: "UTC",
    });
    assert.equal(garbage.status, 422);
    assert.doesNotMatch(await garbage.text(), /hello/);
  } finally {
    await f.t.dispose();
  }
});

test("export writes series, removals and edited occurrences that import back unchanged", async () => {
  const f = await setup();
  try {
    await f.bring("default", { keepReminders: true });
    const response = await f.call("/api/calendars/default/export");
    assert.equal(response.status, 200, await response.clone().text());
    const exported = exportCalendar.response.parse(await response.json());
    assert.equal(exported.filename, "Calendar.ics");
    assert.equal(exported.events, 4);
    assert.equal(exported.truncated, false);
    const parsed = parseCalendar(exported.ics);
    assert.equal(parsed.method, "PUBLISH");
    assert.deepEqual(
      parsed.events.map((event) => [
        event.uid,
        event.summary,
        Boolean(event.rule),
        event.exdates.length,
        Boolean(event.recurrenceId),
        event.allDay,
        event.alarms.length,
      ]),
      [
        ["series-1@google.com", "Stand-up", true, 2, false, false, 0],
        ["single-1@google.com", "Dentist", false, 0, false, false, 1],
        ["series-1@google.com", "Stand-up (afternoon)", false, 0, true, false, 0],
        ["allday-1@google.com", "Conference", false, 0, false, true, 0],
      ],
    );
    // People's addresses stay out of an export.
    assert.doesNotMatch(exported.ics, /ada@example\.test|ATTENDEE/);

    // Another workspace imports the exported file and sees the same events.
    const other = await f.t.signUp("transfer-other@example.test");
    await f.bring("default", {}, other.cookie, exported.ics);
    assert.deepEqual(
      (await f.events(january, other.cookie)).map((event) => [event.title, event.start]),
      (await f.events()).map((event) => [event.title, event.start]),
    );
    // An event made in senlo exports with a generated UID.
    await f.db.delete(calendarEvent).where(eq(calendarEvent.title, "Dentist"));
    assert.equal(
      (
        await f.call("/api/events", "POST", {
          title: "Made here",
          start: "2027-01-13T09:00:00Z",
          end: "2027-01-13T10:00:00Z",
          timezone: "UTC",
        })
      ).status,
      201,
    );
    const second = exportCalendar.response.parse(
      await (await f.call("/api/calendars/default/export")).json(),
    );
    assert.match(second.ics, /UID:[0-9a-f-]{36}@/);
  } finally {
    await f.t.dispose();
  }
});
