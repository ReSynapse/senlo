import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { journalEntries } from "../support/erasure-journal.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  calendarEvent,
  calendarFeed,
  member,
  operatorRestriction,
  user,
} from "../../src/worker/db/schema/index.ts";
import { createCalendarFeed, listCalendarFeeds } from "../../src/core/contracts/calendars.ts";
import { parseCalendar } from "../../src/core/icalendar/index.ts";
import { replayStatements } from "../../src/worker/restore-replay.ts";

const soon = (days: number, hour = 9) => new Date(Date.UTC(2027, 0, 4 + days, hour)).toISOString();

async function setup() {
  const t = await createTestApp();
  const owner = await t.signUp("feeds-owner@example.test");
  const db = createDb(t.env.DB);
  const [account] = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, "feeds-owner@example.test"));
  const [membership] = await db.select().from(member).where(eq(member.userId, account!.id));
  const call = (path: string, method = "GET", body?: unknown, cookie = owner.cookie) =>
    t.request(path, {
      cookie,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const subscribe = async (calendarId = "default", cookie = owner.cookie) => {
    const response = await call("/api/calendar-feeds", "POST", { calendarId }, cookie);
    assert.equal(response.status, 201, await response.clone().text());
    return createCalendarFeed.response.parse(await response.json());
  };
  /** A calendar app fetching the address: no cookie, no headers of ours. */
  const fetchFeed = (url: string) => t.request(new URL(url).pathname, { cookie: "" });
  const add = (body: Record<string, unknown>) =>
    call("/api/events", "POST", { timezone: "UTC", ...body });
  return {
    t,
    db,
    owner,
    userId: account!.id,
    orgId: membership!.organizationId,
    call,
    subscribe,
    fetchFeed,
    add,
  };
}

test("a subscription address serves the calendar read-only, without cookies or attendees", async () => {
  const f = await setup();
  try {
    assert.equal((await f.t.request("/api/calendar-feeds")).status, 401);
    const team = crypto.randomUUID();
    assert.equal(
      (await f.call("/api/calendars", "POST", { id: team, name: "Team", color: "blue" })).status,
      201,
    );
    for (const body of [
      {
        title: "Planning",
        start: soon(0),
        end: soon(0, 10),
        attendees: "ada@example.test",
        location: "Room 4",
      },
      { title: "Weekly", start: soon(1), end: soon(1, 10), recurrence: "FREQ=WEEKLY;COUNT=3" },
      { title: "Team only", start: soon(2), end: soon(2, 10), calendarId: team },
    ])
      assert.equal((await f.add(body)).status, 201);
    // Long past events stay out of the feed.
    await f.db.insert(calendarEvent).values({
      id: crypto.randomUUID(),
      organizationId: f.orgId,
      title: "Ancient",
      start: "2020-01-01T09:00:00.000Z",
      end: "2020-01-01T10:00:00.000Z",
      timezone: "UTC",
    });
    const feed = await f.subscribe();
    assert.match(feed.url, /\/api\/calendar-feeds\/[A-Za-z0-9_-]{43}\.ics$/);
    const response = await f.fetchFeed(feed.url);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/calendar/);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(response.headers.get("set-cookie"), null);
    const text = await response.text();
    const parsed = parseCalendar(text);
    assert.deepEqual(
      parsed.events.map((event) => [event.summary, event.location, Boolean(event.rule)]),
      [
        ["Planning", "Room 4", false],
        ["Weekly", "", true],
      ],
    );
    assert.doesNotMatch(text, /ada@example\.test|ATTENDEE|Ancient|Team only/);
    // Only the hash is stored, and the list never returns the address.
    const [row] = await f.db.select().from(calendarFeed);
    const token = feed.url.split("/").at(-1)!.replace(".ics", "");
    assert.equal(row?.tokenHash.length, 64);
    assert.notEqual(row?.tokenHash, token);
    const listed = listCalendarFeeds.response.parse(
      await (await f.call("/api/calendar-feeds")).json(),
    );
    assert.deepEqual(
      listed.feeds.map((item) => Object.keys(item).sort()),
      [["calendarId", "createdAt"]],
    );
    // A subscribed client cannot write.
    for (const method of ["POST", "PUT", "DELETE"])
      assert.notEqual(
        (await f.t.request(new URL(feed.url).pathname, { method, cookie: "" })).status,
        200,
      );
  } finally {
    await f.t.dispose();
  }
});

test("unknown, malformed, replaced and removed addresses all read as not found", async () => {
  const f = await setup();
  try {
    assert.equal(
      (await f.add({ title: "Planning", start: soon(0), end: soon(0, 10) })).status,
      201,
    );
    const first = await f.subscribe();
    const miss = async (path: string) => {
      const response = await f.t.request(path, { cookie: "" });
      return [response.status, await response.text()];
    };
    const unknown = `/api/calendar-feeds/${"A".repeat(43)}.ics`;
    assert.deepEqual(await miss(unknown), [404, "Not found."]);
    assert.deepEqual(await miss("/api/calendar-feeds/short.ics"), [404, "Not found."]);
    assert.deepEqual(await miss(`/api/calendar-feeds/${"A".repeat(400)}.ics`), [404, "Not found."]);

    const second = await f.subscribe();
    assert.notEqual(second.url, first.url);
    assert.deepEqual(await miss(new URL(first.url).pathname), [404, "Not found."]);
    assert.equal((await f.fetchFeed(second.url)).status, 200);
    assert.equal((await f.db.select().from(calendarFeed)).length, 1);

    assert.equal(
      (await f.call("/api/calendar-feeds/remove", "POST", { calendarId: "default" })).status,
      200,
    );
    assert.deepEqual(await miss(new URL(second.url).pathname), [404, "Not found."]);
    // Removing again is harmless.
    assert.equal(
      (await f.call("/api/calendar-feeds/remove", "POST", { calendarId: "default" })).status,
      200,
    );

    // Both endings are journalled by row id; replay deletes a restored row again.
    const entries = (await journalEntries(f.t.env)).filter(
      (entry) => entry.kind === "calendar_feed_revoked",
    );
    assert.equal(entries.length, 2);
    assert.ok(
      entries.every((entry) => entry.organizationId === f.orgId && entry.subjects.length === 1),
    );
    await f.db.insert(calendarFeed).values({
      id: entries[0]!.subjects[0]!,
      organizationId: f.orgId,
      userId: f.userId,
      calendarKey: "default",
      tokenHash: "0".repeat(64),
      createdAt: 1,
    });
    for (const statement of replayStatements(entries[0]!, Date.now()))
      await f.t.env.DB.prepare(statement.sql)
        .bind(...statement.params)
        .run();
    assert.equal((await f.db.select().from(calendarFeed)).length, 0);
  } finally {
    await f.t.dispose();
  }
});

test("an address ends with the calendar, the membership or a suspension, and is scoped to its owner", async () => {
  const f = await setup();
  try {
    const team = crypto.randomUUID();
    assert.equal(
      (await f.call("/api/calendars", "POST", { id: team, name: "Team", color: "blue" })).status,
      201,
    );
    assert.equal(
      (await f.add({ title: "Team only", start: soon(0), end: soon(0, 10), calendarId: team }))
        .status,
      201,
    );
    // Another workspace cannot subscribe to this calendar.
    const stranger = await f.t.signUp("feeds-stranger@example.test");
    assert.equal(
      (await f.call("/api/calendar-feeds", "POST", { calendarId: team }, stranger.cookie)).status,
      404,
    );
    const teamFeed = await f.subscribe(team);
    const own = await f.subscribe();
    assert.match(await (await f.fetchFeed(teamFeed.url)).text(), /Team only/);
    assert.doesNotMatch(await (await f.fetchFeed(own.url)).text(), /Team only/);

    // Removing the calendar ends its addresses.
    assert.equal(
      (await f.call(`/api/calendars/${team}/remove`, "POST", { revision: 0 })).status,
      200,
    );
    assert.equal((await f.fetchFeed(teamFeed.url)).status, 404);
    assert.equal((await f.fetchFeed(own.url)).status, 200);

    // A suspended account's address stops, and works again when lifted.
    const restriction = crypto.randomUUID();
    await f.db.insert(operatorRestriction).values({
      id: restriction,
      kind: "account_suspension",
      subjectId: f.userId,
      reason: "test",
      startedAt: Date.now(),
    });
    assert.equal((await f.fetchFeed(own.url)).status, 404);
    await f.db.delete(operatorRestriction).where(eq(operatorRestriction.id, restriction));
    assert.equal((await f.fetchFeed(own.url)).status, 200);

    // Leaving the workspace ends it.
    await f.db.delete(member).where(eq(member.userId, f.userId));
    assert.equal((await f.fetchFeed(own.url)).status, 404);
  } finally {
    await f.t.dispose();
  }
});
