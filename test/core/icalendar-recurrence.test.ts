import assert from "node:assert/strict";
import { test } from "node:test";
import {
  IcsError,
  type IcsSeries,
  type IcsTime,
  civilToInstant,
  expandOccurrences,
  parseBasicTime,
  parseCivil,
  parseRecurrenceRule,
  resolveZoneName,
  serializeRecurrenceRule,
} from "../../src/core/icalendar/index.ts";
import {
  civilFromDays,
  daysFromCivil,
  weekdayOfDays,
  windowsZoneNames,
  zoneOffsetMs,
} from "../../src/core/icalendar/time.ts";

const zoned = (basic: string, zone = "America/New_York"): IcsTime => {
  const parsed = parseBasicTime(basic);
  if (parsed.kind !== "local") throw new Error("expected a wall clock");
  return { kind: "zoned", local: parsed.local, zone };
};
const series = (start: IcsTime, rule: string, extra: Partial<IcsSeries> = {}): IcsSeries => ({
  start,
  rule: parseRecurrenceRule(rule),
  ...extra,
});
/** Occurrence starts as `YYYY-MM-DD`. */
const dates = (value: IcsSeries, options: Parameters<typeof expandOccurrences>[1] = {}) =>
  expandOccurrences(value, options).occurrences.map((occurrence) =>
    occurrence.start.kind === "date" ? occurrence.start.date : occurrence.start.local.slice(0, 10),
  );
const instant = (iso: string) => new Date(iso).getTime();

test("civil day arithmetic round-trips and knows its weekdays", () => {
  assert.equal(daysFromCivil(1970, 1, 1), 0);
  assert.equal(weekdayOfDays(0), 3, "1970-01-01 was a Thursday");
  assert.equal(weekdayOfDays(daysFromCivil(2026, 11, 11)), 2, "2026-11-11 is a Wednesday");
  for (const days of [-800_000, -1, 0, 59, 60, 11_016, 20_768, 2_932_896]) {
    const civil = civilFromDays(days);
    assert.equal(daysFromCivil(civil.year, civil.month, civil.day), days);
  }
  assert.deepEqual(civilFromDays(daysFromCivil(2024, 2, 29)), { year: 2024, month: 2, day: 29 });
  assert.throws(() => parseCivil("2026-02-30"), IcsError);
  assert.throws(() => parseCivil("2026-13-01T00:00:00"), IcsError);
});

test("wall clocks convert through clock changes", () => {
  const brussels = (local: string) =>
    new Date(civilToInstant(parseCivil(local), "Europe/Brussels")).toISOString();
  assert.equal(brussels("2026-01-15T09:00:00"), "2026-01-15T08:00:00.000Z");
  assert.equal(brussels("2026-07-15T09:00:00"), "2026-07-15T07:00:00.000Z");
  // 02:30 does not exist on 29 March: read with the offset before the change.
  assert.equal(brussels("2026-03-29T02:30:00"), "2026-03-29T01:30:00.000Z");
  // 02:30 happens twice on 25 October: the first one.
  assert.equal(brussels("2026-10-25T02:30:00"), "2026-10-25T00:30:00.000Z");
  assert.equal(brussels("2026-10-25T03:00:00"), "2026-10-25T02:00:00.000Z");
  assert.equal(
    new Date(civilToInstant(parseCivil("2026-06-01T12:00:00"), "Asia/Kolkata")).toISOString(),
    "2026-06-01T06:30:00.000Z",
  );
  assert.equal(zoneOffsetMs("America/New_York", instant("2026-07-01T00:00:00Z")), -4 * 3_600_000);
  assert.equal(zoneOffsetMs("UTC", 0), 0);
});

test("zone names resolve from IANA, vendor-prefixed and Windows forms only", () => {
  assert.equal(resolveZoneName("Europe/Brussels"), "Europe/Brussels");
  assert.equal(resolveZoneName("/mozilla.org/20050126_1/Europe/Berlin"), "Europe/Berlin");
  assert.equal(
    resolveZoneName("/freeassociation.sourceforge.net/America/Argentina/Buenos_Aires"),
    "America/Argentina/Buenos_Aires",
  );
  assert.equal(resolveZoneName("W. Europe Standard Time"), "Europe/Berlin");
  assert.equal(resolveZoneName("Eastern Standard Time"), "America/New_York");
  assert.equal(resolveZoneName("UTC"), "UTC");
  assert.equal(resolveZoneName("Etc/UTC"), "UTC");
  assert.equal(resolveZoneName("EST"), null, "bare abbreviations are not trusted");
  assert.equal(resolveZoneName("Customized Time Zone"), null);
  assert.equal(resolveZoneName(""), null);
  assert.equal(resolveZoneName("x".repeat(500)), null);
  for (const name of windowsZoneNames())
    assert.ok(resolveZoneName(name), `${name} maps to a zone this runtime knows`);
});

test("rules parse, refuse what is unsupported and serialise back", () => {
  for (const text of [
    "FREQ=DAILY",
    "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;WKST=SU",
    "FREQ=MONTHLY;COUNT=10;BYDAY=1FR",
    "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1",
    "FREQ=YEARLY;UNTIL=20301231T235959Z;BYMONTH=3;BYDAY=-1SU",
    "FREQ=YEARLY;INTERVAL=3;COUNT=10;BYYEARDAY=1,100,200",
    "FREQ=MONTHLY;UNTIL=20270101;BYMONTHDAY=-1",
  ])
    assert.equal(serializeRecurrenceRule(parseRecurrenceRule(text)), text);
  assert.equal(parseRecurrenceRule("rrule:freq=weekly;byday=mo").byDay?.[0]?.day, "MO");
  const code = (text: string) => {
    try {
      parseRecurrenceRule(text);
    } catch (error) {
      return error instanceof IcsError ? error.code : "other";
    }
    return "parsed";
  };
  assert.equal(code("FREQ=HOURLY"), "unsupported_rule");
  assert.equal(code("FREQ=YEARLY;BYWEEKNO=20"), "unsupported_rule");
  assert.equal(code("FREQ=DAILY;BYHOUR=9,17"), "unsupported_rule");
  assert.equal(code("FREQ=FORTNIGHTLY"), "invalid_rule");
  assert.equal(code("INTERVAL=2"), "invalid_rule");
  assert.equal(code("FREQ=DAILY;INTERVAL=0"), "invalid_rule");
  assert.equal(code("FREQ=DAILY;COUNT=5;UNTIL=20270101"), "invalid_rule");
  assert.equal(code("FREQ=WEEKLY;BYDAY=2MO"), "invalid_rule");
  assert.equal(code("FREQ=MONTHLY;BYMONTHDAY=32"), "invalid_rule");
  assert.equal(code("FREQ=DAILY;" + "X=1;".repeat(400)), "invalid_rule");
  assert.equal(code(""), "invalid_rule");
});

test("RFC 5545 examples expand to their published dates", () => {
  const start = zoned("19970902T090000");
  assert.deepEqual(
    dates(
      series(
        zoned("19970901T090000"),
        "FREQ=WEEKLY;INTERVAL=2;UNTIL=19971224T000000Z;WKST=SU;BYDAY=MO,WE,FR",
      ),
    ),
    [
      ...["01", "03", "05", "15", "17", "19", "29"].map((day) => `1997-09-${day}`),
      ...["01", "03", "13", "15", "17", "27", "29", "31"].map((day) => `1997-10-${day}`),
      ...["10", "12", "14", "24", "26", "28"].map((day) => `1997-11-${day}`),
      ...["08", "10", "12", "22"].map((day) => `1997-12-${day}`),
    ],
  );
  // The week start changes which weeks an every-other-week rule lands on.
  assert.deepEqual(
    dates(series(zoned("19970805T090000"), "FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=MO")),
    ["1997-08-05", "1997-08-10", "1997-08-19", "1997-08-24"],
  );
  assert.deepEqual(
    dates(series(zoned("19970805T090000"), "FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=SU")),
    ["1997-08-05", "1997-08-17", "1997-08-19", "1997-08-31"],
  );
  assert.deepEqual(dates(series(zoned("19970905T090000"), "FREQ=MONTHLY;COUNT=10;BYDAY=1FR")), [
    "1997-09-05",
    "1997-10-03",
    "1997-11-07",
    "1997-12-05",
    "1998-01-02",
    "1998-02-06",
    "1998-03-06",
    "1998-04-03",
    "1998-05-01",
    "1998-06-05",
  ]);
  assert.deepEqual(
    dates(
      series(
        zoned("19970910T090000"),
        "FREQ=MONTHLY;INTERVAL=18;COUNT=10;BYMONTHDAY=10,11,12,13,14,15",
      ),
    ),
    [
      ...[10, 11, 12, 13, 14, 15].map((day) => `1997-09-${day}`),
      ...[10, 11, 12, 13].map((day) => `1999-03-${day}`),
    ],
  );
  assert.deepEqual(
    dates(series(start, "FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13", { exdates: [start] }), {
      before: instant("2001-01-01T00:00:00Z"),
    }),
    ["1998-02-13", "1998-03-13", "1998-11-13", "1999-08-13", "2000-10-13"],
  );
  assert.deepEqual(
    dates(series(zoned("19970904T090000"), "FREQ=MONTHLY;COUNT=3;BYDAY=TU,WE,TH;BYSETPOS=3")),
    ["1997-09-04", "1997-10-07", "1997-11-06"],
  );
  assert.deepEqual(
    dates(series(zoned("19970929T090000"), "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-2"), {
      before: instant("1998-04-01T00:00:00Z"),
    }),
    [
      "1997-09-29",
      "1997-10-30",
      "1997-11-27",
      "1997-12-30",
      "1998-01-29",
      "1998-02-26",
      "1998-03-30",
    ],
  );
  assert.deepEqual(
    dates(series(zoned("19970519T090000"), "FREQ=YEARLY;BYDAY=20MO"), {
      before: instant("2000-01-01T00:00:00Z"),
    }),
    ["1997-05-19", "1998-05-18", "1999-05-17"],
  );
  assert.deepEqual(
    dates(series(zoned("19970101T090000"), "FREQ=YEARLY;INTERVAL=3;COUNT=10;BYYEARDAY=1,100,200")),
    [
      "1997-01-01",
      "1997-04-10",
      "1997-07-19",
      "2000-01-01",
      "2000-04-09",
      "2000-07-18",
      "2003-01-01",
      "2003-04-10",
      "2003-07-19",
      "2006-01-01",
    ],
  );
  assert.deepEqual(
    dates(
      series(
        zoned("19961105T090000"),
        "FREQ=YEARLY;INTERVAL=4;BYMONTH=11;BYDAY=TU;BYMONTHDAY=2,3,4,5,6,7,8",
      ),
      {
        before: instant("2005-01-01T00:00:00Z"),
      },
    ),
    ["1996-11-05", "2000-11-07", "2004-11-02"],
  );
  const january = dates(
    series(
      zoned("19980101T090000"),
      "FREQ=YEARLY;UNTIL=20000131T140000Z;BYMONTH=1;BYDAY=SU,MO,TU,WE,TH,FR,SA",
    ),
  );
  assert.equal(january.length, 93);
  assert.equal(january[0], "1998-01-01");
  assert.equal(january.at(-1), "2000-01-31");
  assert.deepEqual(
    dates(series(zoned("19980101T090000"), "FREQ=DAILY;UNTIL=20000131T140000Z;BYMONTH=1")),
    january,
  );
  // An impossible date (30 February) is skipped, not moved.
  assert.deepEqual(
    dates(series(zoned("20070115T090000"), "FREQ=MONTHLY;BYMONTHDAY=15,30;COUNT=5")),
    ["2007-01-15", "2007-01-30", "2007-02-15", "2007-03-15", "2007-03-30"],
  );
  assert.deepEqual(
    dates(series(zoned("19970310T090000"), "FREQ=YEARLY;INTERVAL=2;COUNT=10;BYMONTH=1,2,3")),
    [
      "1997-03-10",
      "1999-01-10",
      "1999-02-10",
      "1999-03-10",
      "2001-01-10",
      "2001-02-10",
      "2001-03-10",
      "2003-01-10",
      "2003-02-10",
      "2003-03-10",
    ],
  );
});

test("month ends, leap days and last weekdays behave like other calendars", () => {
  assert.deepEqual(
    dates(series(zoned("20260131T100000", "Europe/Brussels"), "FREQ=MONTHLY;COUNT=4")),
    ["2026-01-31", "2026-03-31", "2026-05-31", "2026-07-31"],
    "a monthly rule on the 31st skips shorter months",
  );
  assert.deepEqual(
    dates(
      series(zoned("20260131T100000", "Europe/Brussels"), "FREQ=MONTHLY;COUNT=4;BYMONTHDAY=-1"),
    ),
    ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"],
  );
  assert.deepEqual(dates(series({ kind: "date", date: "2024-02-29" }, "FREQ=YEARLY;COUNT=3")), [
    "2024-02-29",
    "2028-02-29",
    "2032-02-29",
  ]);
  assert.deepEqual(
    dates(series(zoned("20260130T170000", "Europe/Brussels"), "FREQ=MONTHLY;COUNT=3;BYDAY=-1FR")),
    ["2026-01-30", "2026-02-27", "2026-03-27"],
  );
});

test("a series keeps its wall clock across clock changes", () => {
  const { occurrences } = expandOccurrences(
    series(zoned("20260323T090000", "Europe/Brussels"), "FREQ=WEEKLY;COUNT=3"),
  );
  assert.deepEqual(
    occurrences.map((occurrence) => new Date(occurrence.instant).toISOString()),
    ["2026-03-23T08:00:00.000Z", "2026-03-30T07:00:00.000Z", "2026-04-06T07:00:00.000Z"],
  );
  assert.deepEqual(
    occurrences.map((occurrence) => occurrence.key),
    ["20260323T090000", "20260330T090000", "20260406T090000"],
  );
  // 02:30 is skipped on 29 March; that day's occurrence lands after the gap.
  const night = expandOccurrences(
    series(zoned("20260328T023000", "Europe/Brussels"), "FREQ=DAILY;COUNT=3"),
  );
  assert.deepEqual(
    night.occurrences.map((occurrence) => new Date(occurrence.instant).toISOString()),
    ["2026-03-28T01:30:00.000Z", "2026-03-29T01:30:00.000Z", "2026-03-30T00:30:00.000Z"],
  );
});

test("windows return the same occurrences as a full expansion", () => {
  const cases: [IcsTime, string][] = [
    [zoned("20000103T083000", "Europe/Brussels"), "FREQ=DAILY"],
    [zoned("20100104T090000", "America/Los_Angeles"), "FREQ=WEEKLY;INTERVAL=3;BYDAY=MO,TH;WKST=SU"],
    [zoned("20050131T120000", "Asia/Tokyo"), "FREQ=MONTHLY;INTERVAL=5;BYMONTHDAY=-1"],
    [zoned("19990329T190000", "Australia/Sydney"), "FREQ=MONTHLY;BYDAY=-1MO"],
    [{ kind: "date", date: "1988-01-15" }, "FREQ=YEARLY"],
    [
      { kind: "utc", local: "2016-06-01T00:00:00" },
      "FREQ=YEARLY;INTERVAL=2;BYMONTH=6,12;BYDAY=1SU",
    ],
    [{ kind: "floating", local: "2012-01-01T23:30:00" }, "FREQ=DAILY;INTERVAL=7"],
  ];
  const after = instant("2026-10-20T00:00:00Z");
  const before = instant("2027-03-10T00:00:00Z");
  for (const [start, rule] of cases) {
    const full = expandOccurrences(series(start, rule), {
      before,
      limit: 10_000,
      zone: "Europe/Brussels",
    });
    assert.equal(full.truncated, false, rule);
    const expected = full.occurrences.filter((occurrence) => occurrence.instant >= after);
    const windowed = expandOccurrences(series(start, rule), {
      after,
      before,
      zone: "Europe/Brussels",
    });
    assert.ok(expected.length > 0, `${rule} has occurrences in the window`);
    assert.deepEqual(windowed.occurrences, expected, rule);
  }
});

test("COUNT counts from the start, even when the window is far later", () => {
  const weekly = series(zoned("20200106T090000", "Europe/Brussels"), "FREQ=WEEKLY;COUNT=10");
  assert.deepEqual(dates(weekly, { after: instant("2026-01-01T00:00:00Z") }), []);
  assert.deepEqual(dates(weekly, { after: instant("2020-03-01T00:00:00Z") }), [
    "2020-03-02",
    "2020-03-09",
  ]);
  // DTSTART is the first occurrence even when the rule would not produce it.
  assert.deepEqual(
    dates(series(zoned("20260107T090000", "Europe/Brussels"), "FREQ=WEEKLY;COUNT=3;BYDAY=MO")),
    ["2026-01-07", "2026-01-12", "2026-01-19"],
  );
});

test("exceptions and extra dates apply across value forms", () => {
  const start = zoned("20261102T090000", "Europe/Brussels");
  const value = series(start, "FREQ=DAILY;COUNT=5", {
    exdates: [
      { kind: "utc", local: "2026-11-03T08:00:00" },
      { kind: "zoned", local: "2026-11-04T03:00:00", zone: "America/New_York" },
      { kind: "floating", local: "2026-11-05T09:00:00" },
    ],
    rdates: [{ kind: "zoned", local: "2026-11-20T14:00:00", zone: "Europe/Brussels" }],
  });
  assert.deepEqual(dates(value), ["2026-11-02", "2026-11-06", "2026-11-20"]);
  const allDay = series({ kind: "date", date: "2026-11-02" }, "FREQ=DAILY;UNTIL=20261105", {
    exdates: [{ kind: "date", date: "2026-11-03" }],
  });
  assert.deepEqual(dates(allDay), ["2026-11-02", "2026-11-04", "2026-11-05"]);
  // An all-day series compares UNTIL by date even when it carries a time.
  assert.deepEqual(
    dates(series({ kind: "date", date: "2026-11-02" }, "FREQ=DAILY;UNTIL=20261104T000000Z")),
    ["2026-11-02", "2026-11-03", "2026-11-04"],
  );
  assert.deepEqual(
    expandOccurrences({ start: { kind: "date", date: "2026-11-02" } }, { zone: "Europe/Brussels" })
      .occurrences,
    [
      {
        start: { kind: "date", date: "2026-11-02" },
        instant: instant("2026-11-01T23:00:00Z"),
        key: "20261102",
      },
    ],
  );
});

test("expansion is bounded by the limit and by work, and reports truncation", () => {
  const endless = series(zoned("20260101T090000", "Europe/Brussels"), "FREQ=DAILY");
  const limited = expandOccurrences(endless, { limit: 5 });
  assert.equal(limited.occurrences.length, 5);
  assert.equal(limited.truncated, true);
  // A rule that can never match ends instead of spinning.
  const started = performance.now();
  const never = expandOccurrences(
    series(zoned("20260101T090000", "Europe/Brussels"), "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30"),
  );
  assert.equal(never.occurrences.length, 1);
  const sparse = expandOccurrences(
    series(
      zoned("20260101T090000", "Europe/Brussels"),
      "FREQ=DAILY;INTERVAL=99999;BYMONTHDAY=31;BYMONTH=2",
    ),
  );
  assert.equal(sparse.occurrences.length, 1);
  const huge = expandOccurrences(
    series(zoned("19000101T090000", "Europe/Brussels"), "FREQ=DAILY;COUNT=9999999"),
    {
      after: instant("2026-01-01T00:00:00Z"),
      before: instant("2026-01-08T00:00:00Z"),
    },
  );
  assert.ok(huge.occurrences.length === 7 || huge.truncated);
  assert.ok(performance.now() - started < 5000, "bounded work");
});
