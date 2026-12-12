import assert from "node:assert/strict";
import { test } from "node:test";
import {
  IcsError,
  type IcsEventInput,
  expandOccurrences,
  icsTimeToInstant,
  parseCalendar,
  parseIcsDuration,
  parseRecurrenceRule,
  serializeCalendar,
} from "../../src/core/icalendar/index.ts";

const ics = (...lines: string[]) => `${lines.join("\r\n")}\r\n`;
const iso = (ms: number) => new Date(ms).toISOString();
const code = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error instanceof IcsError ? error.code : "other";
  }
  return "ok";
};

// Shaped like a Google Calendar export: X-WR headers, a full VTIMEZONE, a
// weekly series with an exception and an override, an all-day event.
const google = ics(
  "BEGIN:VCALENDAR",
  "PRODID:-//Google Inc//Google Calendar 70.9054//EN",
  "VERSION:2.0",
  "CALSCALE:GREGORIAN",
  "METHOD:PUBLISH",
  "X-WR-CALNAME:Work",
  "X-WR-TIMEZONE:America/New_York",
  "BEGIN:VTIMEZONE",
  "TZID:America/New_York",
  "X-LIC-LOCATION:America/New_York",
  "BEGIN:DAYLIGHT",
  "TZOFFSETFROM:-0500",
  "TZOFFSETTO:-0400",
  "TZNAME:EDT",
  "DTSTART:19700308T020000",
  "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
  "END:DAYLIGHT",
  "BEGIN:STANDARD",
  "TZOFFSETFROM:-0400",
  "TZOFFSETTO:-0500",
  "TZNAME:EST",
  "DTSTART:19701101T020000",
  "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
  "END:STANDARD",
  "END:VTIMEZONE",
  "BEGIN:VEVENT",
  "DTSTART;TZID=America/New_York:20261102T093000",
  "DTEND;TZID=America/New_York:20261102T100000",
  "RRULE:FREQ=WEEKLY;WKST=SU;UNTIL=20270201T045959Z;BYDAY=MO,WE",
  "EXDATE;TZID=America/New_York:20261104T093000",
  "DTSTAMP:20261111T080000Z",
  "ORGANIZER;CN=Ada Lovelace:mailto:Ada@Example.com",
  "UID:6rkv3o1example@google.com",
  "ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN=Ada Lo",
  " velace;X-NUM-GUESTS=0:mailto:ada@example.com",
  'ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN="Hopper, Grace":mailto:grace@example.org',
  "CREATED:20261001T120000Z",
  "DESCRIPTION:Agenda:\\n1. Review\\, then plan\\; bring notes\\\\files\\nJoin: https",
  " ://meet.example.com/abc",
  "LAST-MODIFIED:20261101T120000Z",
  "LOCATION:Room 4\\, Floor 2",
  "SEQUENCE:3",
  "STATUS:CONFIRMED",
  "SUMMARY:Stand-up",
  "TRANSP:OPAQUE",
  "BEGIN:VALARM",
  "ACTION:DISPLAY",
  "DESCRIPTION:This is an event reminder",
  "TRIGGER:-P0DT0H30M0S",
  "END:VALARM",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "DTSTART;TZID=America/New_York:20261109T110000",
  "DTEND;TZID=America/New_York:20261109T113000",
  "RECURRENCE-ID;TZID=America/New_York:20261109T093000",
  "UID:6rkv3o1example@google.com",
  "SEQUENCE:4",
  "SUMMARY:Stand-up (moved)",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "DTSTART;VALUE=DATE:20261224",
  "DTEND;VALUE=DATE:20261227",
  "UID:holiday@google.com",
  "SUMMARY:Holiday",
  "TRANSP:TRANSPARENT",
  "END:VEVENT",
  "END:VCALENDAR",
);

test("a Google export reads into typed events", () => {
  const calendar = parseCalendar(google);
  assert.equal(calendar.method, "PUBLISH");
  assert.equal(calendar.name, "Work");
  assert.equal(calendar.zone, "America/New_York");
  assert.deepEqual(calendar.skipped, []);
  const [series, override, holiday] = calendar.events;
  assert.ok(series && override && holiday);
  assert.deepEqual(series.start, {
    kind: "zoned",
    local: "2026-11-02T09:30:00",
    zone: "America/New_York",
  });
  assert.deepEqual(series.end, {
    kind: "zoned",
    local: "2026-11-02T10:00:00",
    zone: "America/New_York",
  });
  assert.equal(series.uid, "6rkv3o1example@google.com");
  assert.equal(series.sequence, 3);
  assert.equal(series.summary, "Stand-up");
  assert.equal(series.location, "Room 4, Floor 2");
  assert.equal(
    series.description,
    "Agenda:\n1. Review, then plan; bring notes\\files\nJoin: https://meet.example.com/abc",
  );
  assert.equal(series.status, "confirmed");
  assert.equal(series.transparency, "opaque");
  assert.deepEqual(series.rule, {
    freq: "weekly",
    interval: 1,
    until: { kind: "utc", local: "2027-02-01T04:59:59" },
    byDay: [{ day: "MO" }, { day: "WE" }],
    weekStart: "SU",
  });
  assert.deepEqual(series.exdates, [
    { kind: "zoned", local: "2026-11-04T09:30:00", zone: "America/New_York" },
  ]);
  assert.deepEqual(series.organizer, { email: "ada@example.com", name: "Ada Lovelace" });
  assert.deepEqual(series.attendees, [
    {
      email: "ada@example.com",
      name: "Ada Lovelace",
      role: "required",
      status: "accepted",
      type: "individual",
    },
    {
      email: "grace@example.org",
      name: "Hopper, Grace",
      role: "optional",
      status: "needs-action",
      rsvp: true,
      type: "individual",
    },
  ]);
  assert.deepEqual(series.alarms, [
    {
      action: "display",
      trigger: { kind: "relative", seconds: -1800, related: "start" },
      description: "This is an event reminder",
    },
  ]);
  assert.equal(series.created, "2026-10-01T12:00:00.000Z");
  assert.equal(series.stamp, "2026-11-11T08:00:00.000Z");
  assert.deepEqual(override.recurrenceId, {
    kind: "zoned",
    local: "2026-11-09T09:30:00",
    zone: "America/New_York",
  });
  assert.equal(override.sequence, 4);
  assert.equal(holiday.allDay, true);
  assert.deepEqual(holiday.start, { kind: "date", date: "2026-12-24" });
  assert.deepEqual(holiday.end, { kind: "date", date: "2026-12-27" });
  assert.equal(holiday.transparency, "transparent");
  // The series, its exception and its end date work together.
  const { occurrences } = expandOccurrences(
    { start: series.start, rule: series.rule, exdates: series.exdates },
    { before: Date.parse("2026-11-17T00:00:00Z") },
  );
  assert.deepEqual(
    occurrences.map((occurrence) => iso(occurrence.instant)),
    [
      "2026-11-02T14:30:00.000Z",
      "2026-11-09T14:30:00.000Z",
      "2026-11-11T14:30:00.000Z",
      "2026-11-16T14:30:00.000Z",
    ],
  );
  assert.equal(
    occurrences[1]!.key,
    "20261109T093000",
    "the override's RECURRENCE-ID names this occurrence",
  );
});

// Shaped like an Outlook/Exchange meeting request: Windows zone names, a
// VTIMEZONE without a location hint, X-MICROSOFT properties.
const outlook = ics(
  "BEGIN:VCALENDAR",
  "PRODID:-//Microsoft Corporation//Outlook 16.0 MIMEDIR//EN",
  "VERSION:2.0",
  "METHOD:REQUEST",
  "X-MS-OLK-FORCEINSPECTOROPEN:TRUE",
  "BEGIN:VTIMEZONE",
  "TZID:W. Europe Standard Time",
  "BEGIN:STANDARD",
  "DTSTART:16011028T030000",
  "RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=10",
  "TZOFFSETFROM:+0200",
  "TZOFFSETTO:+0100",
  "END:STANDARD",
  "BEGIN:DAYLIGHT",
  "DTSTART:16010325T020000",
  "RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=3",
  "TZOFFSETFROM:+0100",
  "TZOFFSETTO:+0200",
  "END:DAYLIGHT",
  "END:VTIMEZONE",
  "BEGIN:VTIMEZONE",
  "TZID:Customized Time Zone",
  "BEGIN:STANDARD",
  "DTSTART:16011104T020000",
  "RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11",
  "TZOFFSETFROM:-0400",
  "TZOFFSETTO:-0500",
  "END:STANDARD",
  "BEGIN:DAYLIGHT",
  "DTSTART:16010311T020000",
  "RRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3",
  "TZOFFSETFROM:-0500",
  "TZOFFSETTO:-0400",
  "END:DAYLIGHT",
  "END:VTIMEZONE",
  "BEGIN:VEVENT",
  'ATTENDEE;CN="Grace Hopper";RSVP=TRUE:mailto:grace@example.org',
  "CLASS:PUBLIC",
  "CREATED:20261110T090000Z",
  "DESCRIPTION:Quarterly review \\n",
  'DTEND;TZID="W. Europe Standard Time":20261203T150000',
  "DTSTAMP:20261110T090000Z",
  'DTSTART;TZID="W. Europe Standard Time":20261203T140000',
  "LAST-MODIFIED:20261110T090000Z",
  "LOCATION:Microsoft Teams Meeting",
  'ORGANIZER;CN="Ada Lovelace":mailto:ada@example.com',
  "PRIORITY:5",
  "SEQUENCE:0",
  "SUMMARY;LANGUAGE=en-us:Quarterly review",
  "TRANSP:OPAQUE",
  "UID:040000008200E00074C5B7101A82E00800000000A0F1",
  "X-MICROSOFT-CDO-BUSYSTATUS:TENTATIVE",
  "X-MICROSOFT-CDO-INTENDEDSTATUS:BUSY",
  "BEGIN:VALARM",
  "TRIGGER:-PT15M",
  "ACTION:DISPLAY",
  "DESCRIPTION:Reminder",
  "END:VALARM",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:custom-zone@example.com",
  "DTSTAMP:20261110T090000Z",
  "DTSTART;TZID=Customized Time Zone:20260710T090000",
  "DTEND;TZID=Customized Time Zone:20260710T100000",
  "SUMMARY:Summer call",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:custom-zone-winter@example.com",
  "DTSTAMP:20261110T090000Z",
  "DTSTART;TZID=Customized Time Zone:20261210T090000",
  "DURATION:PT45M",
  "SUMMARY:Winter call",
  "END:VEVENT",
  "END:VCALENDAR",
);

test("an Outlook request maps Windows zones and falls back to the file's own zone rules", () => {
  const calendar = parseCalendar(outlook);
  assert.equal(calendar.method, "REQUEST");
  const [meeting, summer, winter] = calendar.events;
  assert.ok(meeting && summer && winter);
  assert.deepEqual(meeting.start, {
    kind: "zoned",
    local: "2026-12-03T14:00:00",
    zone: "Europe/Berlin",
  });
  assert.equal(iso(icsTimeToInstant(meeting.start)), "2026-12-03T13:00:00.000Z");
  assert.equal(meeting.summary, "Quarterly review");
  assert.equal(meeting.description, "Quarterly review \n");
  assert.deepEqual(meeting.attendees, [
    { email: "grace@example.org", name: "Grace Hopper", rsvp: true },
  ]);
  assert.deepEqual(meeting.notes, []);
  // No zone name to map: the VTIMEZONE's offsets give the instant.
  assert.deepEqual(summer.start, { kind: "utc", local: "2026-07-10T13:00:00" });
  assert.deepEqual(summer.notes, ["zone_unresolved"]);
  assert.deepEqual(winter.start, { kind: "utc", local: "2026-12-10T14:00:00" });
  assert.deepEqual(winter.end, { kind: "utc", local: "2026-12-10T14:45:00" });
});

// Shaped like Apple Calendar and Proton Calendar exports.
const apple = ics(
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Apple Inc.//macOS 15.1//EN",
  "CALSCALE:GREGORIAN",
  "BEGIN:VTIMEZONE",
  "TZID:Europe/Brussels",
  "BEGIN:DAYLIGHT",
  "TZOFFSETFROM:+0100",
  "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
  "DTSTART:19810329T020000",
  "TZNAME:CEST",
  "TZOFFSETTO:+0200",
  "END:DAYLIGHT",
  "BEGIN:STANDARD",
  "TZOFFSETFROM:+0200",
  "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
  "DTSTART:19961027T030000",
  "TZNAME:CET",
  "TZOFFSETTO:+0100",
  "END:STANDARD",
  "END:VTIMEZONE",
  "BEGIN:VEVENT",
  "CREATED:20261101T101500Z",
  "UID:8F2C1D3E-0000-4A6B-9C7D-EXAMPLE00001",
  "DTEND;TZID=Europe/Brussels:20261115T123000",
  "SUMMARY:Déjeuner — Chez Léon 🍽",
  "LAST-MODIFIED:20261101T101600Z",
  "DTSTAMP:20261101T101600Z",
  "DTSTART;TZID=Europe/Brussels:20261115T113000",
  "SEQUENCE:1",
  "RRULE:FREQ=MONTHLY;BYDAY=3SU;COUNT=6",
  "BEGIN:VALARM",
  "X-WR-ALARMUID:11111111-2222-3333-4444-555555555555",
  "UID:11111111-2222-3333-4444-555555555555",
  "TRIGGER;VALUE=DATE-TIME:20261115T090000Z",
  "ACTION:AUDIO",
  "END:VALARM",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:floating@example",
  "DTSTAMP:20261101T101600Z",
  "DTSTART:20261120T080000",
  "DURATION:PT1H30M",
  "SUMMARY:Run",
  "END:VEVENT",
  "END:VCALENDAR",
);
const proton = ics(
  "BEGIN:VCALENDAR",
  "PRODID:-//Proton AG//WebCalendar 5.0.40.2//EN",
  "VERSION:2.0",
  "CALSCALE:GREGORIAN",
  "BEGIN:VEVENT",
  "UID:Zm9vYmFy_example@proton.me",
  "DTSTAMP:20261028T101112Z",
  "DTSTART;TZID=Europe/Zurich:20261201T090000",
  "DTEND;TZID=Europe/Zurich:20261201T093000",
  "SUMMARY:Sync",
  "SEQUENCE:0",
  "RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20270105T225959Z",
  "EXDATE;TZID=Europe/Zurich:20261222T090000,20261229T090000",
  "X-PM-SESSION-KEY:redacted",
  "BEGIN:VALARM",
  "TRIGGER:-PT10M",
  "ACTION:EMAIL",
  "SUMMARY:Sync",
  "DESCRIPTION:Sync",
  "ATTENDEE:mailto:me@proton.me",
  "END:VALARM",
  "END:VEVENT",
  "END:VCALENDAR",
);

test("Apple and Proton exports read, including emoji, alarms and multi-value exceptions", () => {
  const [lunch, run] = parseCalendar(apple).events;
  assert.ok(lunch && run);
  assert.equal(lunch.summary, "Déjeuner — Chez Léon 🍽");
  assert.deepEqual(lunch.alarms, [
    { action: "audio", trigger: { kind: "absolute", instant: "2026-11-15T09:00:00.000Z" } },
  ]);
  assert.deepEqual(lunch.rule, {
    freq: "monthly",
    interval: 1,
    count: 6,
    byDay: [{ day: "SU", nth: 3 }],
  });
  assert.deepEqual(run.start, { kind: "floating", local: "2026-11-20T08:00:00" });
  assert.deepEqual(run.end, { kind: "floating", local: "2026-11-20T09:30:00" });
  // A floating time is read in the reader's zone.
  assert.equal(iso(icsTimeToInstant(run.start, "Europe/Brussels")), "2026-11-20T07:00:00.000Z");
  const [sync] = parseCalendar(proton).events;
  assert.ok(sync);
  assert.equal(sync.exdates.length, 2);
  assert.deepEqual(sync.alarms, [
    {
      action: "email",
      trigger: { kind: "relative", seconds: -600, related: "start" },
      description: "Sync",
    },
  ]);
  const { occurrences } = expandOccurrences({
    start: sync.start,
    rule: sync.rule,
    exdates: sync.exdates,
  });
  assert.deepEqual(
    occurrences.map((occurrence) => occurrence.key),
    ["20261201T090000", "20261208T090000", "20261215T090000", "20270105T090000"],
  );
});

test("a reply carries the method and the answering attendee", () => {
  const reply = parseCalendar(
    ics(
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Example//EN",
      "METHOD:REPLY",
      "BEGIN:VEVENT",
      "UID:meeting-1@example.net",
      "DTSTAMP:20261111T101500Z",
      "DTSTART:20261203T130000Z",
      "DTEND:20261203T140000Z",
      "SEQUENCE:2",
      "ORGANIZER:MAILTO:ada@example.net",
      "ATTENDEE;PARTSTAT=DECLINED:MAILTO:Grace@Example.org",
      "ATTENDEE;PARTSTAT=ACCEPTED:mailto:grace@example.org",
      "ATTENDEE:tel:+3212345678",
      "END:VEVENT",
      "END:VCALENDAR",
    ),
  );
  assert.equal(reply.method, "REPLY");
  assert.deepEqual(reply.events[0]!.attendees, [
    { email: "grace@example.org", status: "declined" },
  ]);
  assert.deepEqual(reply.events[0]!.organizer, { email: "ada@example.net" });
});

test("durations parse and refuse nonsense", () => {
  assert.equal(parseIcsDuration("PT15M"), 900);
  assert.equal(parseIcsDuration("-P1DT2H"), -(86_400 + 7200));
  assert.equal(parseIcsDuration("P2W"), 1_209_600);
  assert.equal(parseIcsDuration("-P0DT0H30M0S"), -1800);
  assert.equal(
    code(() => parseIcsDuration("P")),
    "invalid_time",
  );
  assert.equal(
    code(() => parseIcsDuration("15 minutes")),
    "invalid_time",
  );
});

test("broken events are skipped and counted; the rest of the file is kept", () => {
  const event = (...lines: string[]) => [
    "BEGIN:VEVENT",
    "DTSTAMP:20261111T080000Z",
    ...lines,
    "END:VEVENT",
  ];
  const calendar = parseCalendar(
    ics(
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      ...event("UID:good", "DTSTART:20261111T090000Z", "SUMMARY:Good"),
      ...event("UID:no-start", "SUMMARY:No start"),
      ...event("UID:bad-date", "DTSTART:20261340T090000Z"),
      ...event("UID:backwards", "DTSTART:20261111T090000Z", "DTEND:20261111T080000Z"),
      ...event("UID:mixed", "DTSTART;VALUE=DATE:20261111", "DTEND:20261112T080000Z"),
      ...event("UID:garbage", "DTSTART:20261111T090000Z", "this line has no colon"),
      ...event("DTSTART:20261111T090000Z", "SUMMARY:No uid", "RRULE:FREQ=HOURLY"),
      ...event(
        "UID:bad-rule",
        "DTSTART;VALUE=DATE:20261111",
        "RRULE:FREQ=SOMETIMES",
        "EXDATE:nonsense",
      ),
      "END:VCALENDAR",
    ),
  );
  assert.deepEqual(
    calendar.events.map((item) => [item.uid, item.notes]),
    [
      ["good", []],
      ["", ["missing_uid", "recurrence_unsupported"]],
      ["bad-rule", ["recurrence_invalid"]],
    ],
  );
  assert.deepEqual(calendar.events[2]!.end, { kind: "date", date: "2026-11-12" });
  assert.deepEqual(
    Object.fromEntries(calendar.skipped.map(({ reason, count }) => [reason, count])),
    { missing_start: 1, invalid_time: 3, malformed: 1 },
  );
});

test("hostile input is bounded and fails with a typed error", () => {
  assert.equal(
    code(() => parseCalendar("")),
    "not_calendar",
  );
  assert.equal(
    code(() => parseCalendar("<html>not a calendar</html>")),
    "not_calendar",
  );
  assert.equal(
    code(() => parseCalendar("BEGIN:VEVENT\r\nEND:VEVENT\r\n")),
    "not_calendar",
  );
  assert.equal(
    code(() => parseCalendar("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nEND:VCALENDAR\r\n")),
    "malformed",
  );
  assert.equal(
    code(() => parseCalendar("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\n")),
    "malformed",
  );
  assert.equal(
    code(() => parseCalendar("END:VCALENDAR\r\n")),
    "malformed",
  );
  assert.equal(
    code(() => parseCalendar("x".repeat(2000), { maxLength: 1000 })),
    "too_large",
  );
  assert.equal(
    code(() =>
      parseCalendar(`BEGIN:VCALENDAR\r\n${"X-A:1\r\n".repeat(50)}END:VCALENDAR\r\n`, {
        maxLines: 20,
      }),
    ),
    "too_many_lines",
  );
  assert.equal(
    code(() =>
      parseCalendar(`${"BEGIN:VCALENDAR\r\n".repeat(10)}${"END:VCALENDAR\r\n".repeat(10)}`),
    ),
    "malformed",
    "nesting is capped",
  );
  // Only the first events are returned; the rest are counted.
  const many = parseCalendar(
    `BEGIN:VCALENDAR\r\n${"BEGIN:VEVENT\r\nUID:a\r\nDTSTART:20261111T090000Z\r\nEND:VEVENT\r\n".repeat(30)}END:VCALENDAR\r\n`,
    { maxEvents: 10 },
  );
  assert.equal(many.events.length, 10);
  assert.deepEqual(many.skipped, [{ reason: "too_many_events", count: 20 }]);
  // A huge folded line, thousands of attendees and thousands of dates stay bounded.
  const started = performance.now();
  const heavy = parseCalendar(
    ics(
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:heavy",
      "DTSTART:20261111T090000Z",
      `SUMMARY:${"a".repeat(70)}`,
      ...Array.from({ length: 5000 }, () => ` ${"b".repeat(70)}`),
      ...Array.from({ length: 3000 }, (_, index) => `ATTENDEE:mailto:person${index}@example.com`),
      `EXDATE:${Array.from({ length: 6000 }, () => "20261112T090000Z").join(",")}`,
      "RRULE:FREQ=DAILY",
      "END:VEVENT",
      "END:VCALENDAR",
    ),
  );
  const [event] = heavy.events;
  assert.ok(event);
  assert.ok(event.summary.length <= 32 * 1024);
  assert.ok(event.notes.includes("text_truncated"));
  assert.equal(event.attendees.length, 1000);
  assert.ok(event.exdates.length <= 4000);
  assert.ok(event.notes.includes("attendees_truncated"));
  assert.ok(event.notes.includes("dates_truncated"));
  assert.ok(performance.now() - started < 5000);
  // Lone line feeds, a byte-order mark and blank lines are tolerated.
  const loose = parseCalendar(
    "﻿BEGIN:VCALENDAR\n\nBEGIN:VEVENT\nUID:x\nDTSTART:20261111T090000Z\nEND:VEVENT\nEND:VCALENDAR",
  );
  assert.equal(loose.events.length, 1);
});

const sample: IcsEventInput[] = [
  {
    uid: "series-1@example.net",
    sequence: 2,
    summary: "Planning; part 1, \\ and more",
    description: "Line one\nLine two",
    location: "Brussels, Room 2",
    url: "https://example.net/app/calendar",
    status: "confirmed",
    transparency: "opaque",
    start: { kind: "zoned", local: "2026-11-16T09:00:00", zone: "Europe/Brussels" },
    end: { kind: "zoned", local: "2026-11-16T10:00:00", zone: "Europe/Brussels" },
    rule: parseRecurrenceRule("FREQ=WEEKLY;BYDAY=MO,TH;UNTIL=20270131T225959Z"),
    exdates: [{ kind: "zoned", local: "2026-11-19T09:00:00", zone: "Europe/Brussels" }],
    rdates: [{ kind: "zoned", local: "2026-11-21T14:00:00", zone: "Europe/Brussels" }],
    organizer: { email: "ada@example.net", name: "Ada: Lovelace" },
    attendees: [
      {
        email: "grace@example.org",
        name: 'Grace "Amazing" Hopper',
        role: "required",
        status: "needs-action",
        rsvp: true,
      },
      { email: "alan@example.org", role: "optional", status: "tentative" },
    ],
    alarms: [
      {
        action: "display",
        trigger: { kind: "relative", seconds: -900, related: "start" },
        description: "Soon",
      },
      {
        action: "email",
        trigger: { kind: "absolute", instant: "2026-11-16T07:00:00.000Z" },
        description: "Today",
      },
    ],
    created: "2026-11-01T10:00:00.000Z",
    lastModified: "2026-11-02T10:00:00.000Z",
    stamp: "2026-11-11T08:00:00.000Z",
  },
  {
    uid: "series-1@example.net",
    sequence: 3,
    summary: "Planning (moved)",
    start: { kind: "zoned", local: "2026-11-23T11:00:00", zone: "America/New_York" },
    end: { kind: "zoned", local: "2026-11-23T12:00:00", zone: "America/New_York" },
    recurrenceId: { kind: "zoned", local: "2026-11-23T09:00:00", zone: "Europe/Brussels" },
    stamp: "2026-11-11T08:00:00.000Z",
  },
  {
    uid: "allday@example.net",
    summary: "Offsite",
    start: { kind: "date", date: "2026-12-01" },
    end: { kind: "date", date: "2026-12-03" },
    rule: parseRecurrenceRule("FREQ=YEARLY;COUNT=3"),
    stamp: "2026-11-11T08:00:00.000Z",
  },
  {
    uid: "utc@example.net",
    summary: "Launch",
    start: { kind: "utc", local: "2026-12-10T15:00:00" },
    end: { kind: "utc", local: "2026-12-10T15:30:00" },
    stamp: "2026-11-11T08:00:00.000Z",
  },
];

test("serialised calendars read back unchanged", () => {
  const text = serializeCalendar({ method: "request", name: "Team, shared", events: sample });
  assert.ok(text.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//senlo//Calendar//EN\r\n"));
  assert.ok(text.endsWith("END:VCALENDAR\r\n"));
  const calendar = parseCalendar(text);
  assert.equal(calendar.method, "REQUEST");
  assert.equal(calendar.name, "Team, shared");
  assert.deepEqual(calendar.skipped, []);
  assert.equal(calendar.events.length, sample.length);
  for (const [index, input] of sample.entries()) {
    const parsed = calendar.events[index]!;
    for (const key of Object.keys(input) as (keyof IcsEventInput)[])
      assert.deepEqual(parsed[key], input[key], `${input.uid} ${key}`);
    assert.deepEqual(parsed.notes, []);
  }
  assert.equal(text.match(/BEGIN:VTIMEZONE/g)?.length, 2, "one definition per zone used");
});

test("lines fold at 75 octets without splitting characters", () => {
  const text = serializeCalendar({
    events: [
      {
        uid: "fold@example.net",
        summary: `${"é".repeat(60)} ${"🍽".repeat(40)} ${"x".repeat(200)}`,
        start: { kind: "utc", local: "2026-12-10T15:00:00" },
        end: { kind: "utc", local: "2026-12-10T15:30:00" },
      },
    ],
  });
  const encoder = new TextEncoder();
  for (const line of text.split("\r\n")) assert.ok(encoder.encode(line).length <= 75, line);
  assert.ok(!text.includes("�"));
  assert.equal(
    parseCalendar(text).events[0]!.summary,
    `${"é".repeat(60)} ${"🍽".repeat(40)} ${"x".repeat(200)}`,
  );
});

test("caller text cannot inject properties or attendees", () => {
  const text = serializeCalendar({
    method: "REQUEST\r\nX-EVIL:1",
    name: "Name\r\nATTENDEE:mailto:evil@example.com",
    events: [
      {
        uid: "inject\r\nATTENDEE:mailto:evil@example.com",
        summary: "Hello\r\nATTENDEE:mailto:evil@example.com\nORGANIZER:mailto:evil@example.com",
        location: "Somewhere\u0000\u0007",
        description: "a\rb",
        url: "javascript:alert(1)",
        start: { kind: "zoned", local: "2026-12-10T15:00:00", zone: "Europe/Brussels" },
        end: { kind: "zoned", local: "2026-12-10T15:30:00", zone: "Europe/Brussels" },
        organizer: {
          email: "ada@example.net\r\nATTENDEE:mailto:evil@example.com",
          name: 'Ada"\r\nX-EVIL:1',
        },
        attendees: [
          { email: "ok@example.org", name: "Ok;ROLE=CHAIR:mailto:evil@example.com" },
          { email: "bad address@example.org" },
          { email: "evil@example.com\r\nATTENDEE:mailto:evil2@example.com" },
        ],
      },
    ],
  });
  for (const line of text.split("\r\n")) assert.ok(!/^(X-EVIL|METHOD:REQUEST.)/.test(line), line);
  const calendar = parseCalendar(text);
  assert.equal(calendar.method, undefined, "an unreadable method is dropped");
  const [event] = calendar.events;
  assert.ok(event);
  assert.equal(calendar.events.length, 1);
  assert.deepEqual(
    event.attendees.map((attendee) => attendee.email),
    ["ok@example.org", "invalid@invalid.invalid"],
    "only the well-formed address is written; broken ones collapse to a placeholder",
  );
  assert.equal(event.attendees[0]!.role, "required");
  assert.equal(event.organizer?.email, "invalid@invalid.invalid");
  assert.equal(event.url, undefined);
  assert.equal(
    event.summary,
    "Hello\nATTENDEE:mailto:evil@example.com\nORGANIZER:mailto:evil@example.com",
  );
  assert.equal(event.description, "a\nb");
});

test("generated zone definitions agree with the zone database", () => {
  // Rename each zone so the parser must use the generated VTIMEZONE rules.
  for (const zone of [
    "Europe/Brussels",
    "America/New_York",
    "Australia/Sydney",
    "Asia/Kolkata",
    "America/Sao_Paulo",
    "Asia/Tokyo",
    "America/St_Johns",
    "Pacific/Auckland",
  ]) {
    const events = ["01-15", "03-20", "04-10", "07-04", "10-20", "11-10", "12-24"].map(
      (day, index) => ({
        uid: `zone-${index}`,
        start: { kind: "zoned" as const, local: `2026-${day}T09:30:00`, zone },
        end: { kind: "zoned" as const, local: `2026-${day}T10:30:00`, zone },
        rule: parseRecurrenceRule("FREQ=YEARLY;COUNT=2"),
      }),
    );
    const text = serializeCalendar({ events }, { now: new Date("2026-11-11T00:00:00Z") });
    const renamed = text.replaceAll(zone, "Private Zone");
    const parsed = parseCalendar(renamed);
    assert.equal(parsed.events.length, events.length);
    for (const [index, event] of parsed.events.entries()) {
      assert.deepEqual(event.notes, ["zone_unresolved"], zone);
      assert.equal(
        iso(icsTimeToInstant(event.start)),
        iso(icsTimeToInstant(events[index]!.start)),
        `${zone} ${events[index]!.start.local}`,
      );
    }
  }
});
