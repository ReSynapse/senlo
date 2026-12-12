import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CalendarModel,
  EventFormModel,
  calendarDays,
  dateOf,
  dayBlocks,
  eventInstant,
  eventLocal,
  eventsOn,
  isAllDay,
  meetingLink,
  monthOf,
  overlaps,
  weekDays,
  weekStartOf,
} from "../../src/core/models/calendar.ts";
import * as c from "../../src/core/contracts/mail.ts";
import type { ApiClient } from "../../src/core/api/client.ts";
import type { Endpoint } from "../../src/core/api/endpoint.ts";

const event = (id: string): c.CalendarEvent => ({
  id,
  title: id,
  revision: 0,
  start: "2026-10-10T10:00:00.000Z",
  end: "2026-10-10T11:00:00.000Z",
  timezone: "Europe/Brussels",
  location: "",
  attendees: "",
  sourceMailId: "source",
  isDemo: false,
});
const fake = (handler: (endpoint: Endpoint, input: Record<string, unknown>) => unknown) =>
  ({
    call: async (endpoint: Endpoint, input: Record<string, unknown> = {}) =>
      handler(endpoint, input),
  }) as ApiClient;

test("calendar timezone conversion rejects missing times, requires repeated-time choices and spans every event day", () => {
  assert.equal(eventLocal("2026-10-10T10:00:00Z", "Europe/Brussels"), "2026-10-10T12:00");
  assert.equal(eventInstant("2026-10-10T12:00", "Europe/Brussels"), "2026-10-10T10:00:00.000Z");
  assert.throws(() => eventInstant("2026-03-29T02:30", "Europe/Brussels"));
  assert.throws(() => eventInstant("2026-03-29T02:30", "Europe/Brussels", "earlier"));
  assert.throws(() => eventInstant("2026-10-25T02:30", "Europe/Brussels"));
  assert.equal(
    eventInstant("2026-10-25T02:30", "Europe/Brussels", "earlier"),
    "2026-10-25T00:30:00.000Z",
  );
  assert.equal(
    eventInstant("2026-10-25T02:30", "Europe/Brussels", "later"),
    "2026-10-25T01:30:00.000Z",
  );
  const days = calendarDays("2026-10", "Europe/Brussels");
  const change = days.find((d) => d.date === "2026-10-25")!;
  assert.equal((Date.parse(change.end) - Date.parse(change.start)) / 3600000, 25);
  const multi = { ...event("multi"), start: "2026-09-30T22:00:00Z", end: "2026-10-02T22:00:00Z" };
  assert.deepEqual(
    days.filter((d) => overlaps(multi, d.start, d.end)).map((d) => d.date),
    ["2026-10-01", "2026-10-02"],
  );
});

test("calendar paging and month changes reject stale requests and workspace mutations", async () => {
  let resolve!: (value: unknown) => void,
    pending = false;
  const response = new Promise((r) => {
    resolve = r;
  });
  const model = new CalendarModel(
    fake((endpoint, input) => {
      if (pending) return response;
      if (endpoint === c.listEvents)
        return {
          events: [event((input.query as { cursor?: string }).cursor ? "second" : "first")],
          nextCursor: (input.query as { cursor?: string }).cursor ? null : "first",
        };
      return {};
    }),
    "Europe/Brussels",
    "2026-10-09T00:00:00Z",
  );
  try {
    await model.load();
    await model.more();
    assert.equal(model.events.peek().length, 2);
    assert.equal(model.nextCursor.peek(), null);
    pending = true;
    const old = model.load();
    model.reset();
    resolve({ events: [event("old")], nextCursor: null });
    await old;
    assert.equal(model.events.peek().length, 0);
  } finally {
    model[Symbol.dispose]();
  }
});

test("event editing preserves exact instants, revisions and links and validates before saving", async () => {
  let body: unknown,
    calls = 0;
  const existing = {
    ...event("repeat"),
    start: "2026-10-25T01:30:15.500Z",
    end: "2026-10-25T02:30:15.500Z",
    revision: 3,
  };
  const calendar = new CalendarModel(
    fake((endpoint, input) => {
      if (endpoint === c.updateEvent) {
        body = input.body;
        calls++;
        return { event: existing };
      }
      return { events: [], nextCursor: null };
    }),
    "UTC",
    "2026-10-09T00:00:00Z",
  );
  const form = new EventFormModel(calendar, existing, null, "UTC");
  try {
    form.title.value = "Renamed";
    assert.equal(await form.submit(), true);
    assert.deepEqual(body, {
      title: "Renamed",
      start: existing.start,
      end: existing.end,
      timezone: existing.timezone,
      location: "",
      attendees: "",
      sourceMailId: "source",
      reminders: [],
      // An edit always states the repeat rule; null is a single event.
      recurrence: null,
      revision: 3,
    });
    form.end.value = "2026-10-24T01:00";
    assert.equal(await form.submit(), false);
    assert.equal(calls, 1);
    assert.match(form.error.peek()!, /End must be after start/);
    form.start.value = "2026-10-25T02:31";
    form.end.value = "2026-10-25T04:00";
    assert.equal(await form.submit(), false);
    assert.match(form.error.peek()!, /earlier or later/);
    form.disambiguation.value = "later";
    form.linked.value = false;
    assert.equal(await form.submit(), true);
    assert.equal((body as { sourceMailId: string | null }).sourceMailId, null);
  } finally {
    form[Symbol.dispose]();
    calendar[Symbol.dispose]();
  }
});

test("changing months drops a late page and a workspace change drops a late event save", async () => {
  let resolvePage!: (value: unknown) => void, resolveSave!: (value: unknown) => void;
  const page = new Promise((r) => {
      resolvePage = r;
    }),
    save = new Promise((r) => {
      resolveSave = r;
    });
  const model = new CalendarModel(
    fake((endpoint, input) => {
      if (endpoint === c.createEvent) return save;
      if ((input.query as { cursor?: string }).cursor) return page;
      return { events: [event("current")], nextCursor: "current" };
    }),
    "UTC",
    "2026-10-09T00:00:00Z",
  );
  try {
    await model.load();
    const more = model.more();
    model.changeMonth(1);
    resolvePage({ events: [event("old-page")], nextCursor: null });
    await more;
    assert.ok(model.events.peek().every((e) => e.id !== "old-page"));
    const pending = model.save({
      title: "Previous workspace",
      start: "2026-10-10T10:00:00Z",
      end: "2026-10-10T11:00:00Z",
      timezone: "UTC",
    });
    model.reset();
    resolveSave({ event: event("old-save") });
    assert.equal(await pending, false);
    assert.equal(model.events.peek().length, 0);
    assert.equal(model.notice.peek(), "");
    assert.equal(model.busy.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});

test("opening a newer event discards an older read that finishes later", async () => {
  let resolve!: (value: unknown) => void;
  const old = new Promise((r) => {
    resolve = r;
  });
  const model = new CalendarModel(
    fake((_endpoint, input) =>
      (input.params as { id: string }).id === "old" ? old : { event: event("new") },
    ),
    "UTC",
  );
  try {
    const pending = model.read("old");
    assert.equal((await model.read("new"))?.id, "new");
    resolve({ event: event("old") });
    assert.equal(await pending, null);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a calendar success notice clears when the month changes or the next change starts", async () => {
  const model = new CalendarModel(
    fake((endpoint) => {
      if (endpoint === c.deleteEvent) return {};
      if (endpoint === c.createEvent) throw new Error("Save failed");
      return { events: [event("current")], nextCursor: null };
    }),
    "UTC",
    "2026-10-09T00:00:00Z",
  );
  try {
    await model.load();
    assert.equal(await model.remove("current"), true);
    assert.equal(model.notice.peek(), "Event removed. The conversation is kept.");
    model.changeMonth(1);
    assert.equal(model.notice.peek(), "");
    assert.equal(await model.remove("current"), true);
    const failed = await model.save({
      title: "Next",
      start: "2026-10-10T10:00:00Z",
      end: "2026-10-10T11:00:00Z",
      timezone: "UTC",
    });
    assert.equal(failed, false);
    assert.equal(model.notice.peek(), "");
    assert.ok(model.error.peek());
  } finally {
    model[Symbol.dispose]();
  }
});

test("monthOf matches Temporal's month for month edges, the date line and DST changes", () => {
  const zones = [
    "UTC",
    "Europe/Brussels",
    "America/Los_Angeles",
    "Pacific/Kiritimati",
    "Pacific/Pago_Pago",
    "Asia/Kathmandu",
  ];
  const instants = [
    "2026-01-01T00:00:00Z",
    "2025-12-31T23:59:59.999Z",
    "2026-02-28T23:30:00Z",
    "2026-03-29T00:59:00Z",
    "2026-03-29T01:00:00Z",
    "2026-10-31T23:30:00Z",
    "2026-11-01T09:30:00Z",
    "2028-02-29T12:00:00Z",
    "0999-06-15T12:00:00Z",
  ];
  for (const zone of zones)
    for (const instant of instants)
      assert.equal(
        monthOf(instant, zone),
        eventLocal(instant, zone).slice(0, 7),
        `${instant} ${zone}`,
      );
  assert.throws(() => monthOf("2026-01-01T00:00:00Z", "Mars/Olympus"), RangeError);
});

test("weeks start on Monday and all-day events keep their dates in any viewing zone", () => {
  assert.equal(weekStartOf("2026-11-01"), "2026-10-26");
  assert.equal(weekStartOf("2026-11-02"), "2026-11-02");
  assert.equal(weekStartOf("2026-11-08"), "2026-11-02");
  assert.equal(dateOf("2026-11-01T23:30:00Z", "Asia/Tokyo"), "2026-11-02");
  const days = weekDays("2026-10-19", "Europe/Brussels");
  assert.deepEqual(
    days.map((d) => d.date),
    [
      "2026-10-19",
      "2026-10-20",
      "2026-10-21",
      "2026-10-22",
      "2026-10-23",
      "2026-10-24",
      "2026-10-25",
    ],
  );
  // The clock change makes Sunday 25 hours long.
  assert.equal((Date.parse(days[6]!.end) - Date.parse(days[6]!.start)) / 3600000, 25);
  // Brussels midnight to midnight two days later: an all-day event on the 20th and 21st.
  const holiday = {
    ...event("holiday"),
    start: "2026-10-19T22:00:00.000Z",
    end: "2026-10-21T22:00:00.000Z",
  };
  assert.equal(isAllDay(holiday), true);
  assert.equal(isAllDay(event("meeting")), false);
  assert.equal(isAllDay({ ...holiday, end: holiday.start }), false);
  // Viewed from New York the dates float rather than shifting by six hours.
  const york = weekDays("2026-10-19", "America/New_York");
  assert.deepEqual(
    york.filter((d) => eventsOn([holiday], d).length).map((d) => d.date),
    ["2026-10-20", "2026-10-21"],
  );
});

test("week columns place timed events by wall clock and split overlaps into lanes", () => {
  const day = weekDays("2026-11-02", "UTC")[0]!;
  const at = (id: string, start: string, end: string) => ({
    ...event(id),
    start: `2026-11-02T${start}:00.000Z`,
    end: `2026-11-02T${end}:00.000Z`,
  });
  const overnight = {
    ...event("overnight"),
    start: "2026-11-01T22:00:00.000Z",
    end: "2026-11-02T01:00:00.000Z",
  };
  const blocks = dayBlocks(
    [
      at("a", "09:00", "10:00"),
      at("b", "09:30", "11:00"),
      at("c", "10:00", "10:05"),
      at("d", "13:00", "14:00"),
      overnight,
    ],
    day,
    "UTC",
  );
  const by = Object.fromEntries(blocks.map((b) => [b.event.id, b]));
  assert.deepEqual([by.overnight!.top, by.overnight!.height, by.overnight!.lanes], [0, 60, 1]);
  assert.deepEqual([by.a!.top, by.a!.height, by.a!.lane, by.a!.lanes], [540, 60, 0, 2]);
  assert.deepEqual([by.b!.lane, by.b!.lanes], [1, 2]);
  // A five-minute event gets a 15-minute block and reuses the freed first lane.
  assert.deepEqual([by.c!.top, by.c!.height, by.c!.lane, by.c!.lanes], [600, 15, 0, 2]);
  assert.deepEqual([by.d!.lane, by.d!.lanes], [0, 1]);
});

test("week view queries its seven days, steps by week and keeps dates when switching views", async () => {
  const queries: { start: string; end: string }[] = [];
  const model = new CalendarModel(
    fake((endpoint, input) => {
      if (endpoint === c.listEvents) queries.push(input.query as { start: string; end: string });
      return { events: [], nextCursor: null };
    }),
    "UTC",
    "2026-11-04T09:00:00Z",
    undefined,
    "week",
  );
  try {
    assert.equal(model.week.peek(), "2026-11-02");
    await model.load();
    // A day of margin on each side catches floating all-day events.
    assert.deepEqual(queries.at(-1), {
      start: "2026-11-01T00:00:00.000Z",
      end: "2026-11-10T00:00:00.000Z",
    });
    model.step(1);
    assert.equal(model.week.peek(), "2026-11-09");
    model.setView("month");
    assert.equal(model.month.peek(), "2026-11");
    assert.equal(model.view.peek(), "month");
    model.openDay("2026-12-24");
    assert.deepEqual([model.view.peek(), model.week.peek()], ["week", "2026-12-21"]);
    model.focus("2027-01-01T03:00:00Z");
    assert.deepEqual([model.month.peek(), model.week.peek()], ["2027-01", "2026-12-28"]);
  } finally {
    model[Symbol.dispose]();
  }
});

test("all-day events save midnight to the midnight after the last date, and grid picks preset times", async () => {
  let body: unknown;
  const calendar = new CalendarModel(
    fake((endpoint, input) => {
      if (endpoint === c.createEvent) body = input.body;
      return { events: [], nextCursor: null, event: event("x") };
    }),
    "Europe/Brussels",
    "2026-10-09T00:00:00Z",
  );
  const preset = { start: "2026-10-20T07:00:00.000Z", end: "2026-10-20T08:00:00.000Z" };
  const form = new EventFormModel(calendar, null, null, "Europe/Brussels", undefined, preset);
  try {
    assert.deepEqual(
      [form.start.peek(), form.end.peek()],
      ["2026-10-20T09:00", "2026-10-20T10:00"],
    );
    assert.equal(form.allDay.peek(), false);
    form.title.value = "Offsite";
    form.setAllDay(true);
    assert.deepEqual([form.startDate.peek(), form.endDate.peek()], ["2026-10-20", "2026-10-20"]);
    form.endDate.value = "2026-10-19";
    assert.equal(await form.submit(), false);
    assert.match(form.error.peek()!, /on or after the start date/);
    form.endDate.value = "2026-10-24";
    assert.equal(await form.submit(), true);
    // The clock changes on the 25th; the end is still Brussels midnight.
    assert.deepEqual(
      [(body as { start: string }).start, (body as { end: string }).end],
      ["2026-10-19T22:00:00.000Z", "2026-10-24T22:00:00.000Z"],
    );
    const reopened = new EventFormModel(
      calendar,
      { ...event("offsite"), ...(body as { start: string; end: string }) },
      null,
      "UTC",
    );
    assert.deepEqual(
      [reopened.allDay.peek(), reopened.startDate.peek(), reopened.endDate.peek()],
      [true, "2026-10-20", "2026-10-24"],
    );
    reopened.setAllDay(false);
    assert.deepEqual(
      [reopened.start.peek(), reopened.end.peek()],
      ["2026-10-20T09:00", "2026-10-24T10:00"],
    );
    reopened[Symbol.dispose]();
  } finally {
    form[Symbol.dispose]();
    calendar[Symbol.dispose]();
  }
});

test("the event form sends a repeat rule and the reach of a change to one occurrence", async () => {
  const sent: { endpoint: Endpoint; body?: unknown; query?: unknown }[] = [];
  const occurrence: c.CalendarEvent = {
    ...event("series~20261109T090000"),
    start: "2026-11-09T08:00:00.000Z",
    end: "2026-11-09T08:30:00.000Z",
    recurrence: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO",
    seriesId: "series",
    occurrence: "20261109T090000",
  };
  const calendar = new CalendarModel(
    fake((endpoint, input) => {
      sent.push({ endpoint, body: input.body, query: input.query });
      if (endpoint === c.updateEvent) return { event: occurrence };
      if (endpoint === c.deleteEvent) return { deleted: true };
      if (endpoint === c.createEvent) return { event: occurrence };
      return { events: [], nextCursor: null };
    }),
    "UTC",
    "2026-11-01T00:00:00Z",
  );
  const form = new EventFormModel(calendar, occurrence, null, "UTC");
  try {
    assert.equal(form.occurrence.value, true);
    assert.deepEqual(form.repeat.value.days, ["MO"]);
    form.repeat.value = { ...form.repeat.value, every: 1, days: ["MO", "TH"] };
    assert.equal(await form.submit("following"), true);
    const update = sent.find((call) => call.endpoint === c.updateEvent)!.body as Record<
      string,
      unknown
    >;
    assert.equal(update.recurrence, "FREQ=WEEKLY;BYDAY=MO,TH");
    assert.equal(update.scope, "following");
    assert.equal(await calendar.remove(occurrence.id, "all"), true);
    assert.deepEqual(sent.find((call) => call.endpoint === c.deleteEvent)!.query, {
      scope: "all",
    });
    // Out-of-range choices stop before anything is sent.
    const before = sent.length;
    form.repeat.value = { ...form.repeat.value, every: 0 };
    assert.equal(await form.submit("all"), false);
    assert.match(form.error.value ?? "", /Repeat every/);
    assert.equal(sent.length, before);
  } finally {
    form[Symbol.dispose]();
  }
  // A new single event names no rule, so its saved request keeps its earlier form.
  const fresh = new EventFormModel(calendar, null, null, "UTC", "2026-11-01T00:00:00Z");
  try {
    fresh.title.value = "Once";
    assert.equal(await fresh.submit(), true);
    const created = sent.find((call) => call.endpoint === c.createEvent)!.body as object;
    assert.equal("recurrence" in created, false);
  } finally {
    fresh[Symbol.dispose]();
  }
});

test("meetingLink finds the call address in an invitation's location", () => {
  assert.equal(
    meetingLink("https://meet.google.com/doh-btjr-yub"),
    "https://meet.google.com/doh-btjr-yub",
  );
  assert.equal(
    meetingLink("Room 4, or join at https://zoom.us/j/123?pwd=abc."),
    "https://zoom.us/j/123?pwd=abc",
  );
  assert.equal(meetingLink("Microsoft Teams Meeting"), null);
  assert.equal(meetingLink("javascript:alert(1)"), null);
  assert.equal(meetingLink(""), null);
  assert.equal(meetingLink(undefined), null);
});
