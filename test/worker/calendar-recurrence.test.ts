import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { eventPage, eventSchema } from "../../src/core/contracts/mail.ts";

// Mondays 09:00 in Brussels, starting 2 November 2026 (08:00Z in winter).
const weekly = {
  title: "Stand-up",
  start: "2026-11-02T08:00:00Z",
  end: "2026-11-02T08:30:00Z",
  timezone: "Europe/Brussels",
  location: "Studio",
  attendees: "team@example.test",
  sourceMailId: null,
  recurrence: "FREQ=WEEKLY",
};

async function setup() {
  const t = await createTestApp();
  const owner = await t.signUp("series-owner@example.test");
  const call = (path: string, method = "GET", body?: unknown, cookie = owner.cookie) =>
    t.request(path, {
      cookie,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const create = async (body: unknown, cookie = owner.cookie) => {
    const response = await call("/api/events", "POST", body, cookie);
    assert.equal(response.status, 201);
    return eventSchema.parse(((await response.json()) as { event: unknown }).event);
  };
  const list = async (query: string, cookie = owner.cookie) => {
    const response = await call(`/api/events?${query}`, "GET", undefined, cookie);
    assert.equal(response.status, 200);
    return eventPage.parse(await response.json());
  };
  const event = async (response: Response) =>
    eventSchema.parse(((await response.json()) as { event: unknown }).event);
  return { t, owner, call, create, list, event };
}
const november = "start=2026-11-01T00:00:00Z&end=2026-12-01T00:00:00Z";
const starts = (page: { events: { start: string }[] }) => page.events.map((item) => item.start);

test("a repeating event lists its occurrences in a window, across a clock change", async () => {
  const { t, call, create, list } = await setup();
  try {
    const series = await create(weekly);
    assert.equal(series.recurrence, "FREQ=WEEKLY");
    assert.equal(series.seriesId, series.id);
    const page = await list(november);
    assert.deepEqual(starts(page), [
      "2026-11-02T08:00:00.000Z",
      "2026-11-09T08:00:00.000Z",
      "2026-11-16T08:00:00.000Z",
      "2026-11-23T08:00:00.000Z",
      "2026-11-30T08:00:00.000Z",
    ]);
    assert.deepEqual(
      page.events.map((item) => item.id),
      ["20261102", "20261109", "20261116", "20261123", "20261130"].map(
        (day) => `${series.id}~${day}T090000`,
      ),
    );
    assert.ok(page.events.every((item) => item.seriesId === series.id && item.recurrence));
    assert.equal(page.events[1]!.end, "2026-11-09T08:30:00.000Z");
    // 09:00 stays 09:00 after summer time starts: 07:00Z from 29 March.
    const spring = await list("start=2027-03-20T00:00:00Z&end=2027-04-06T00:00:00Z");
    assert.deepEqual(starts(spring), [
      "2027-03-22T08:00:00.000Z",
      "2027-03-29T07:00:00.000Z",
      "2027-04-05T07:00:00.000Z",
    ]);
    // One occurrence reads by its own id; an unknown or malformed one is not found.
    const one = await call(`/api/events/${series.id}~20261109T090000`);
    assert.equal(one.status, 200);
    assert.equal(
      ((await one.json()) as { event: { start: string } }).event.start,
      "2026-11-09T08:00:00.000Z",
    );
    for (const key of ["20261110T090000", "20261109T100000", "nonsense", "20261109"])
      assert.equal((await call(`/api/events/${series.id}~${key}`)).status, 404, key);
    // A single event and a search by text sit beside the occurrences in order.
    await create({
      ...weekly,
      title: "Dentist",
      recurrence: undefined,
      start: "2026-11-09T07:00:00Z",
      end: "2026-11-09T07:30:00Z",
    });
    const mixed = await list(november);
    assert.equal(mixed.events[1]!.title, "Dentist");
    assert.equal(mixed.events.length, 6);
    assert.deepEqual(
      (await list(`${november}&q=dentist`)).events.map((item) => item.title),
      ["Dentist"],
    );
    assert.equal((await list(`${november}&q=stand`)).events.length, 5);
  } finally {
    await t.dispose();
  }
});

test("occurrences page with a cursor and never repeat or skip", async () => {
  const { t, create, list } = await setup();
  try {
    await create({ ...weekly, recurrence: "FREQ=DAILY" });
    await create({
      ...weekly,
      title: "Lunch",
      recurrence: "FREQ=DAILY",
      start: "2026-11-02T11:00:00Z",
      end: "2026-11-02T12:00:00Z",
    });
    for (let day = 2; day <= 6; day++)
      await create({
        ...weekly,
        title: `Single ${day}`,
        recurrence: undefined,
        start: `2026-11-0${day}T08:00:00Z`,
        end: `2026-11-0${day}T09:00:00Z`,
      });
    const window = "start=2026-11-01T00:00:00Z&end=2027-02-01T00:00:00Z";
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await list(cursor ? `${window}&cursor=${encodeURIComponent(cursor)}` : window);
      assert.ok(page.events.length <= 50);
      seen.push(...page.events.map((item) => `${item.start} ${item.id}`));
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    // 91 days of two daily events plus five single events.
    assert.equal(seen.length, 91 * 2 + 5);
    assert.equal(new Set(seen).size, seen.length);
    assert.deepEqual(seen, [...seen].sort(), "in start order");
    assert.equal(pages, 4);
    // Without a window an endless series still answers with one bounded page.
    const open = await list("q=lunch");
    assert.equal(open.events.length, 50);
    assert.ok(open.nextCursor);
  } finally {
    await t.dispose();
  }
});

test("changing one occurrence, following ones or the whole series", async () => {
  const { t, call, create, list, event } = await setup();
  try {
    const series = await create(weekly);
    const edit = { ...weekly, revision: 0, recurrence: undefined };
    // This occurrence only: it becomes its own event and leaves the series.
    const moved = await event(
      await call(`/api/events/${series.id}~20261109T090000`, "PUT", {
        ...edit,
        title: "Stand-up (late)",
        start: "2026-11-09T13:00:00Z",
        end: "2026-11-09T13:30:00Z",
      }),
    );
    assert.equal(moved.seriesId, series.id);
    assert.equal(moved.occurrence, "20261109T090000");
    assert.equal(moved.recurrence, null);
    let page = await list(november);
    assert.deepEqual(starts(page), [
      "2026-11-02T08:00:00.000Z",
      "2026-11-09T13:00:00.000Z",
      "2026-11-16T08:00:00.000Z",
      "2026-11-23T08:00:00.000Z",
      "2026-11-30T08:00:00.000Z",
    ]);
    assert.equal((await call(`/api/events/${series.id}~20261109T090000`)).status, 404, "replaced");
    // The series moved on: the revision read earlier is stale for another change.
    assert.equal(
      (await call(`/api/events/${series.id}~20261116T090000`, "PUT", { ...edit, title: "Stale" }))
        .status,
      409,
    );
    // This and following: the series ends before 23 November and a new one starts.
    const later = await event(
      await call(`/api/events/${series.id}~20261123T090000`, "PUT", {
        ...edit,
        revision: 1,
        scope: "following",
        title: "Stand-up (new room)",
        location: "Room 2",
        start: "2026-11-23T09:00:00Z",
        end: "2026-11-23T09:30:00Z",
      }),
    );
    assert.notEqual(later.id, series.id);
    assert.equal(later.recurrence, "FREQ=WEEKLY");
    page = await list("start=2026-11-01T00:00:00Z&end=2026-12-15T00:00:00Z");
    assert.deepEqual(
      page.events.map((item) => [item.start, item.title]),
      [
        ["2026-11-02T08:00:00.000Z", "Stand-up"],
        ["2026-11-09T13:00:00.000Z", "Stand-up (late)"],
        ["2026-11-16T08:00:00.000Z", "Stand-up"],
        ["2026-11-23T09:00:00.000Z", "Stand-up (new room)"],
        ["2026-11-30T09:00:00.000Z", "Stand-up (new room)"],
        ["2026-12-07T09:00:00.000Z", "Stand-up (new room)"],
        ["2026-12-14T09:00:00.000Z", "Stand-up (new room)"],
      ],
    );
    // The whole first series, from one of its occurrences: every occurrence
    // moves by the same amount, and the edited one follows.
    const whole = await event(
      await call(`/api/events/${series.id}~20261116T090000`, "PUT", {
        ...edit,
        revision: 2,
        scope: "all",
        title: "Morning check-in",
        start: "2026-11-16T07:00:00Z",
        end: "2026-11-16T07:30:00Z",
      }),
    );
    assert.equal(whole.id, series.id);
    assert.equal(whole.start, "2026-11-02T07:00:00.000Z");
    page = await list("start=2026-11-01T00:00:00Z&end=2026-11-22T00:00:00Z");
    assert.deepEqual(
      page.events.map((item) => [item.start, item.title]),
      [
        ["2026-11-02T07:00:00.000Z", "Morning check-in"],
        ["2026-11-09T13:00:00.000Z", "Stand-up (late)"],
        ["2026-11-16T07:00:00.000Z", "Morning check-in"],
      ],
    );
    assert.equal(
      (await event(await call(`/api/events/${moved.id}`))).occurrence,
      "20261109T080000",
    );
    // Stopping the repeat keeps the first occurrence and frees the edited one.
    const stopped = await event(
      await call(`/api/events/${series.id}`, "PUT", {
        ...edit,
        revision: 3,
        recurrence: null,
        start: whole.start,
        end: whole.end,
      }),
    );
    assert.equal(stopped.recurrence, null);
    assert.equal((await event(await call(`/api/events/${moved.id}`))).seriesId, null);
    assert.equal(
      (await list("start=2026-11-01T00:00:00Z&end=2026-11-22T00:00:00Z")).events.length,
      2,
    );
  } finally {
    await t.dispose();
  }
});

test("a counted series keeps its total when it is split", async () => {
  const { t, call, create, list, event } = await setup();
  try {
    const series = await create({ ...weekly, recurrence: "FREQ=WEEKLY;COUNT=6" });
    const later = await event(
      await call(`/api/events/${series.id}~20261116T090000`, "PUT", {
        ...weekly,
        recurrence: "FREQ=WEEKLY;COUNT=6",
        revision: 0,
        scope: "following",
        title: "Second half",
        start: "2026-11-16T08:00:00Z",
        end: "2026-11-16T08:30:00Z",
      }),
    );
    assert.equal(later.recurrence, "FREQ=WEEKLY;COUNT=4");
    const all = await list("start=2026-11-01T00:00:00Z&end=2027-03-01T00:00:00Z");
    assert.deepEqual(
      all.events.map((item) => item.title),
      ["Stand-up", "Stand-up", "Second half", "Second half", "Second half", "Second half"],
    );
    // Splitting at the first occurrence is the same as changing everything.
    const whole = await event(
      await call(`/api/events/${later.id}~20261116T090000`, "PUT", {
        ...weekly,
        revision: 0,
        scope: "following",
        title: "Renamed",
        start: "2026-11-16T08:00:00Z",
        end: "2026-11-16T08:30:00Z",
      }),
    );
    assert.equal(whole.id, later.id);
    assert.equal(whole.recurrence, "FREQ=WEEKLY");
  } finally {
    await t.dispose();
  }
});

test("removing one occurrence, following ones or the series", async () => {
  const { t, call, create, list } = await setup();
  try {
    const series = await create(weekly);
    const edited = await call(`/api/events/${series.id}~20261130T090000`, "PUT", {
      ...weekly,
      recurrence: undefined,
      revision: 0,
      title: "Edited",
      start: "2026-11-30T10:00:00Z",
      end: "2026-11-30T10:30:00Z",
    });
    assert.equal(edited.status, 200);
    assert.equal((await call(`/api/events/${series.id}~20261109T090000`, "DELETE")).status, 200);
    assert.deepEqual(starts(await list(november)), [
      "2026-11-02T08:00:00.000Z",
      "2026-11-16T08:00:00.000Z",
      "2026-11-23T08:00:00.000Z",
      "2026-11-30T10:00:00.000Z",
    ]);
    assert.equal((await call(`/api/events/${series.id}~20261109T090000`, "DELETE")).status, 404);
    assert.equal(
      (await call(`/api/events/${series.id}~20261123T090000?scope=following`, "DELETE")).status,
      200,
    );
    // The edited occurrence on the 30th went with the rest.
    assert.deepEqual(starts(await list("start=2026-11-01T00:00:00Z&end=2027-02-01T00:00:00Z")), [
      "2026-11-02T08:00:00.000Z",
      "2026-11-16T08:00:00.000Z",
    ]);
    assert.equal(
      (await call(`/api/events/${series.id}~20261116T090000?scope=all`, "DELETE")).status,
      200,
    );
    assert.deepEqual((await list(november)).events, []);
    assert.equal((await call(`/api/events/${series.id}`)).status, 404);
    assert.equal((await call(`/api/events/${series.id}?scope=bogus`, "DELETE")).status, 422);
  } finally {
    await t.dispose();
  }
});

test("series stay inside their workspace and refuse bad rules and stale writes", async () => {
  const { t, call, create, list } = await setup();
  try {
    const other = await t.signUp("series-other@example.test");
    const series = await create(weekly);
    const id = `${series.id}~20261109T090000`;
    for (const [method, body] of [
      ["GET", undefined],
      ["PUT", { ...weekly, revision: 0 }],
      ["DELETE", undefined],
    ] as const)
      assert.equal((await call(`/api/events/${id}`, method, body, other.cookie)).status, 404);
    assert.equal(
      (
        await call(
          `/api/events?${november}&cursor=${encodeURIComponent(id)}`,
          "GET",
          undefined,
          other.cookie,
        )
      ).status,
      404,
    );
    assert.deepEqual((await list(november, other.cookie)).events, []);
    for (const recurrence of [
      "FREQ=HOURLY",
      "FREQ=WEEKLY;BYDAY=XX",
      "nonsense",
      "FREQ=DAILY;" + "X".repeat(600),
    ])
      assert.equal(
        (await call("/api/events", "POST", { ...weekly, recurrence })).status,
        422,
        recurrence,
      );
    // Lower-case and spaced rules are stored in one form.
    assert.equal(
      (await create({ ...weekly, recurrence: " freq=weekly;byday=mo,we " })).recurrence,
      "FREQ=WEEKLY;BYDAY=MO,WE",
    );
    // Two changes read at the same revision: one wins, the other changes nothing.
    const writes = await Promise.all([
      call(`/api/events/${series.id}~20261109T090000`, "PUT", {
        ...weekly,
        recurrence: undefined,
        revision: 0,
        title: "First",
      }),
      call(`/api/events/${series.id}~20261116T090000`, "PUT", {
        ...weekly,
        recurrence: undefined,
        revision: 0,
        scope: "following",
        title: "Second",
      }),
      call(`/api/events/${series.id}~20261123T090000`, "PUT", {
        ...weekly,
        recurrence: undefined,
        revision: 0,
        title: "Third",
      }),
    ]);
    assert.deepEqual(writes.map((response) => response.status).sort(), [200, 409, 409]);
    const rows = await t.env.DB.prepare(
      "SELECT count(*) AS n FROM calendar_event WHERE organization_id=(SELECT organization_id FROM calendar_event WHERE id=?)",
    )
      .bind(series.id)
      .first<{ n: number }>();
    // The series, the earlier normalised one and exactly one winning change.
    assert.equal(rows?.n, 3);
  } finally {
    await t.dispose();
  }
});

test("a recovered creation makes the repeating event once", async () => {
  const { t, call, list } = await setup();
  try {
    const id = crypto.randomUUID();
    const first = await call(`/api/event-creations/${id}`, "PUT", weekly);
    assert.equal(first.status, 200);
    const created = (await first.json()) as {
      creation: { input: { recurrence?: string } };
      event: { id: string; recurrence: string; seriesId: string };
    };
    assert.equal(created.creation.input.recurrence, "FREQ=WEEKLY");
    assert.equal(created.event.recurrence, "FREQ=WEEKLY");
    assert.equal(created.event.seriesId, created.event.id);
    // The same request again answers with the same event; different choices conflict.
    const again = await call(`/api/event-creations/${id}`, "PUT", weekly);
    assert.equal(((await again.json()) as { event: { id: string } }).event.id, created.event.id);
    assert.equal(
      (await call(`/api/event-creations/${id}`, "PUT", { ...weekly, recurrence: "FREQ=DAILY" }))
        .status,
      409,
    );
    assert.equal((await list(november)).events.length, 5);
    // A request without a rule keeps the form it had before events could repeat.
    const plain = crypto.randomUUID();
    const { recurrence: _rule, ...single } = weekly;
    const saved = (await (await call(`/api/event-creations/${plain}`, "PUT", single)).json()) as {
      creation: { input: Record<string, unknown> };
    };
    assert.equal("recurrence" in saved.creation.input, false);
    const stored = await t.env.DB.prepare("SELECT input FROM calendar_event_creation WHERE id=?")
      .bind(plain)
      .first<{ input: string }>();
    assert.ok(stored && !stored.input.includes("recurrence"));
  } finally {
    await t.dispose();
  }
});

test("reminders follow a series, its edited occurrences and its successor", async () => {
  const { t, call, create, event } = await setup();
  try {
    const series = await create({ ...weekly, reminders: [10, 60] });
    assert.deepEqual(series.reminders, [10, 60]);
    const edit = { ...weekly, recurrence: undefined, revision: 0 };
    // An occurrence edited on its own keeps the series' reminders unless it names its own.
    const own = await event(
      await call(`/api/events/${series.id}~20261109T090000`, "PUT", { ...edit, title: "Own" }),
    );
    assert.deepEqual(own.reminders, [10, 60]);
    const named = await event(
      await call(`/api/events/${series.id}~20261116T090000`, "PUT", {
        ...edit,
        revision: 1,
        reminders: [5],
      }),
    );
    assert.deepEqual(named.reminders, [5]);
    const later = await event(
      await call(`/api/events/${series.id}~20261123T090000`, "PUT", {
        ...edit,
        revision: 2,
        scope: "following",
        start: "2026-11-23T08:00:00Z",
        end: "2026-11-23T08:30:00Z",
      }),
    );
    assert.deepEqual(later.reminders, [10, 60]);
    const whole = await event(
      await call(`/api/events/${series.id}`, "PUT", { ...weekly, revision: 3, reminders: [] }),
    );
    assert.deepEqual(whole.reminders, []);
    // A stale change leaves no reminder rows behind.
    assert.equal(
      (await call(`/api/events/${series.id}~20261102T090000`, "PUT", { ...edit, revision: 0 }))
        .status,
      409,
    );
    const rows = await t.env.DB.prepare(
      "SELECT count(*) AS n FROM calendar_event_reminder r WHERE NOT EXISTS (SELECT 1 FROM calendar_event e WHERE e.id=r.event_id)",
    ).first<{ n: number }>();
    assert.equal(rows?.n, 0);
    const total = await t.env.DB.prepare(
      "SELECT count(*) AS n FROM calendar_event_reminder",
    ).first<{
      n: number;
    }>();
    // Own (2), named (1) and the successor (2); the series itself has none now.
    assert.equal(total?.n, 5);
  } finally {
    await t.dispose();
  }
});
