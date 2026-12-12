import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { journalEntries } from "../support/erasure-journal.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  calendar,
  calendarEvent,
  calendarHidden,
  member,
  session,
  user,
} from "../../src/worker/db/schema/index.ts";
import { listCalendars, MAX_CALENDARS } from "../../src/core/contracts/calendars.ts";
import { eventPage, eventSchema } from "../../src/core/contracts/mail.ts";
import { replayStatements } from "../../src/worker/restore-replay.ts";

const meeting = {
  title: "Planning",
  start: "2026-11-03T09:00:00Z",
  end: "2026-11-03T10:00:00Z",
  timezone: "UTC",
};

async function setup() {
  const t = await createTestApp();
  const owner = await t.signUp("calendars-owner@example.test");
  const db = createDb(t.env.DB);
  const [account] = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, "calendars-owner@example.test"));
  const [membership] = await db.select().from(member).where(eq(member.userId, account!.id));
  const orgId = membership!.organizationId;
  const call = (path: string, method = "GET", body?: unknown, cookie = owner.cookie) =>
    t.request(path, {
      cookie,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const list = async (cookie = owner.cookie) =>
    listCalendars.response.parse(
      await (await call("/api/calendars", "GET", undefined, cookie)).json(),
    );
  const add = async (name: string, color = "blue", cookie = owner.cookie) => {
    const id = crypto.randomUUID();
    const response = await call("/api/calendars", "POST", { id, name, color }, cookie);
    assert.equal(response.status, 201, await response.clone().text());
    return ((await response.json()) as { calendar: { id: string; revision: number } }).calendar;
  };
  const event = async (response: Response) => {
    assert.ok(response.ok, await response.clone().text());
    return eventSchema.parse(((await response.json()) as { event: unknown }).event);
  };
  const events = async (query = "", cookie = owner.cookie) =>
    eventPage.parse(await (await call(`/api/events?${query}`, "GET", undefined, cookie)).json())
      .events;
  /** A second account joined to the owner's workspace with `role`. */
  const teammate = async (role: string) => {
    const email = `calendars-${role}-${crypto.randomUUID()}@example.test`;
    const person = await t.signUp(email);
    const [theirs] = await db.select({ id: user.id }).from(user).where(eq(user.email, email));
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      userId: theirs!.id,
      role,
      createdAt: new Date(),
    });
    await db
      .update(session)
      .set({ activeOrganizationId: orgId })
      .where(eq(session.userId, theirs!.id));
    return person;
  };
  return { t, db, owner, orgId, call, list, add, event, events, teammate };
}

test("a workspace starts with the built-in calendar; owners add, rename and recolour", async () => {
  const f = await setup();
  try {
    assert.equal((await f.t.request("/api/calendars")).status, 401);
    assert.deepEqual(await f.list(), {
      calendars: [
        {
          id: "default",
          name: "Calendar",
          color: "violet",
          isDefault: true,
          revision: 0,
          hidden: false,
        },
      ],
      canManage: true,
    });
    const team = await f.add("Team");
    const body = { id: crypto.randomUUID(), name: "Holidays", color: "sage" };
    assert.equal((await f.call("/api/calendars", "POST", body)).status, 201);
    // An exact retry returns the saved calendar; different content under the id conflicts.
    assert.equal((await f.call("/api/calendars", "POST", body)).status, 201);
    assert.equal((await f.call("/api/calendars", "POST", { ...body, name: "Other" })).status, 409);
    assert.deepEqual(
      (await f.list()).calendars.map((item) => [item.name, item.color]),
      [
        ["Calendar", "violet"],
        ["Team", "blue"],
        ["Holidays", "sage"],
      ],
    );
    // The built-in calendar gets its row on the first change.
    const renamed = await f.call("/api/calendars/default", "PUT", {
      name: "Studio",
      color: "amber",
      revision: 0,
    });
    assert.equal(renamed.status, 200, await renamed.clone().text());
    const again = await f.call("/api/calendars/default", "PUT", {
      name: "Studio",
      color: "amber",
      revision: 0,
    });
    assert.equal(again.status, 200);
    assert.equal(
      (await f.call("/api/calendars/default", "PUT", { name: "Else", color: "rose", revision: 0 }))
        .status,
      409,
    );
    assert.deepEqual((await f.list()).calendars[0], {
      id: "default",
      name: "Studio",
      color: "amber",
      isDefault: true,
      revision: 1,
      hidden: false,
    });
    const edit = (revision: number) =>
      f.call(`/api/calendars/${team.id}`, "PUT", { name: "Team A", color: "rose", revision });
    assert.equal((await edit(0)).status, 200);
    assert.equal((await edit(0)).status, 409);
    assert.equal(
      (
        await f.call("/api/calendars", "POST", {
          id: crypto.randomUUID(),
          name: "X",
          color: "#fff",
        })
      ).status,
      422,
    );
    assert.equal(
      (await f.call("/api/calendars/default/remove", "POST", { revision: 1 })).status,
      422,
    );
  } finally {
    await f.t.dispose();
  }
});

test("members see calendars and hide their own; only owners and admins of the workspace change them", async () => {
  const f = await setup();
  try {
    const team = await f.add("Team");
    const teammate = await f.teammate("member");
    const seen = await f.list(teammate.cookie);
    assert.equal(seen.canManage, false);
    assert.deepEqual(
      seen.calendars.map((item) => item.name),
      ["Calendar", "Team"],
    );
    const refused = async (cookie: string, status: number) => {
      const attempts = [
        f.call(
          "/api/calendars",
          "POST",
          { id: crypto.randomUUID(), name: "Mine", color: "blue" },
          cookie,
        ),
        f.call(
          `/api/calendars/${team.id}`,
          "PUT",
          { name: "Mine", color: "blue", revision: 0 },
          cookie,
        ),
        f.call(
          "/api/calendars/default",
          "PUT",
          { name: "Mine", color: "blue", revision: 0 },
          cookie,
        ),
        f.call(`/api/calendars/${team.id}/remove`, "POST", { revision: 0 }, cookie),
      ];
      for (const attempt of attempts) assert.equal((await attempt).status, status);
    };
    await refused(teammate.cookie, 403);
    // Hiding is personal: the member's choice does not change the owner's list.
    assert.equal(
      (await f.call(`/api/calendars/${team.id}/hidden`, "PUT", { hidden: true }, teammate.cookie))
        .status,
      200,
    );
    assert.equal(
      (await f.call("/api/calendars/default/hidden", "PUT", { hidden: true }, teammate.cookie))
        .status,
      200,
    );
    assert.deepEqual(
      (await f.list(teammate.cookie)).calendars.map((item) => item.hidden),
      [true, true],
    );
    assert.deepEqual(
      (await f.list()).calendars.map((item) => item.hidden),
      [false, false],
    );
    assert.equal(
      (await f.call(`/api/calendars/${team.id}/hidden`, "PUT", { hidden: false }, teammate.cookie))
        .status,
      200,
    );
    // Another workspace cannot see, change, hide or use the calendar.
    const stranger = await f.t.signUp("calendars-stranger@example.test");
    assert.deepEqual(
      (await f.list(stranger.cookie)).calendars.map((item) => item.id),
      ["default"],
    );
    for (const attempt of [
      f.call(
        `/api/calendars/${team.id}`,
        "PUT",
        { name: "Mine", color: "blue", revision: 0 },
        stranger.cookie,
      ),
      f.call(`/api/calendars/${team.id}/remove`, "POST", { revision: 0 }, stranger.cookie),
      f.call(`/api/calendars/${team.id}/hidden`, "PUT", { hidden: true }, stranger.cookie),
      f.call("/api/events", "POST", { ...meeting, calendarId: team.id }, stranger.cookie),
    ])
      assert.equal((await attempt).status, 404);
    assert.deepEqual((await f.list()).calendars[1]?.name, "Team");
    assert.equal((await f.db.select().from(calendarHidden)).length, 1);
  } finally {
    await f.t.dispose();
  }
});

test("events belong to a calendar, move between calendars and filter by it", async () => {
  const f = await setup();
  try {
    const team = await f.add("Team");
    const plain = await f.event(await f.call("/api/events", "POST", meeting));
    assert.equal(plain.calendarId, "default");
    const placed = await f.event(
      await f.call("/api/events", "POST", { ...meeting, title: "Stand-up", calendarId: team.id }),
    );
    assert.equal(placed.calendarId, team.id);
    assert.equal(
      (await f.call("/api/events", "POST", { ...meeting, calendarId: crypto.randomUUID() })).status,
      404,
    );
    assert.deepEqual(
      (await f.events(`calendarId=${team.id}`)).map((item) => item.title),
      ["Stand-up"],
    );
    assert.deepEqual(
      (await f.events("calendarId=default")).map((item) => item.title),
      ["Planning"],
    );
    // An edit that names no calendar keeps it; naming one moves the event.
    const kept = await f.event(
      await f.call(`/api/events/${placed.id}`, "PUT", {
        ...meeting,
        title: "Stand-up",
        sourceMailId: null,
        revision: placed.revision,
      }),
    );
    assert.equal(kept.calendarId, team.id);
    const moved = await f.event(
      await f.call(`/api/events/${placed.id}`, "PUT", {
        ...meeting,
        title: "Stand-up",
        sourceMailId: null,
        revision: kept.revision,
        calendarId: "default",
      }),
    );
    assert.equal(moved.calendarId, "default");

    // A whole series moves with the occurrences edited out of it.
    const series = await f.event(
      await f.call("/api/events", "POST", {
        ...meeting,
        title: "Weekly",
        recurrence: "FREQ=WEEKLY;COUNT=3",
      }),
    );
    const second = (await f.events("start=2026-11-09T00:00:00Z&end=2026-11-11T00:00:00Z")).find(
      (item) => item.seriesId === series.id,
    );
    assert.ok(second);
    const override = await f.event(
      await f.call(`/api/events/${second.id}`, "PUT", {
        ...meeting,
        title: "Weekly (moved room)",
        start: second.start,
        end: second.end,
        sourceMailId: null,
        revision: second.revision,
      }),
    );
    const master = await f.event(await f.call(`/api/events/${series.id}`));
    const wholeSeries = await f.event(
      await f.call(`/api/events/${series.id}`, "PUT", {
        ...meeting,
        title: "Weekly",
        sourceMailId: null,
        revision: master.revision,
        calendarId: team.id,
      }),
    );
    assert.equal(wholeSeries.calendarId, team.id);
    assert.equal((await f.event(await f.call(`/api/events/${override.id}`))).calendarId, team.id);
    assert.equal(
      (await f.events(`calendarId=${team.id}&start=2026-11-01T00:00:00Z&end=2026-12-01T00:00:00Z`))
        .length,
      3,
    );

    // Durable creation names the calendar too, and replays exactly.
    const creation = crypto.randomUUID();
    const body = {
      ...meeting,
      title: "Review",
      location: "",
      attendees: "",
      sourceMailId: null,
      calendarId: team.id,
    };
    const saved = await f.call(`/api/event-creations/${creation}`, "PUT", body);
    assert.equal(saved.status, 200, await saved.clone().text());
    const replay = (await (
      await f.call(`/api/event-creations/${creation}`, "PUT", body)
    ).json()) as {
      event: { calendarId: string };
    };
    assert.equal(replay.event.calendarId, team.id);
  } finally {
    await f.t.dispose();
  }
});

test("removing a calendar keeps its events, is journalled and replays after a restore", async () => {
  const f = await setup();
  try {
    const team = await f.add("Team");
    const placed = await f.event(
      await f.call("/api/events", "POST", { ...meeting, calendarId: team.id }),
    );
    assert.equal(
      (await f.call(`/api/calendars/${team.id}/hidden`, "PUT", { hidden: true })).status,
      200,
    );
    assert.equal(
      (await f.call(`/api/calendars/${team.id}/remove`, "POST", { revision: 7 })).status,
      409,
    );
    const removed = await f.call(`/api/calendars/${team.id}/remove`, "POST", { revision: 0 });
    assert.deepEqual(await removed.json(), { removed: true, movedEvents: 1 });
    assert.equal((await f.event(await f.call(`/api/events/${placed.id}`))).calendarId, "default");
    assert.equal((await f.db.select().from(calendarHidden)).length, 0);
    assert.deepEqual(
      (await f.list()).calendars.map((item) => item.id),
      ["default"],
    );
    const entries = await journalEntries(f.t.env);
    assert.deepEqual(
      entries.map((entry) => [entry.kind, entry.organizationId, entry.subjects]),
      [["calendar_removed", f.orgId, [team.id]]],
    );
    // A restore brings the calendar and the event's place in it back; replay removes them again.
    await f.db
      .insert(calendar)
      .values({ id: team.id, organizationId: f.orgId, name: "Team", color: "blue", createdAt: 1 });
    await f.db
      .update(calendarEvent)
      .set({ calendarId: team.id })
      .where(eq(calendarEvent.id, placed.id));
    for (const statement of replayStatements(entries[0]!, Date.now()))
      await f.t.env.DB.prepare(statement.sql)
        .bind(...statement.params)
        .run();
    assert.equal((await f.db.select().from(calendar)).length, 0);
    assert.equal((await f.event(await f.call(`/api/events/${placed.id}`))).calendarId, "default");
  } finally {
    await f.t.dispose();
  }
});

test("a workspace holds a bounded number of calendars", async () => {
  const f = await setup();
  try {
    // D1 binds at most 100 values per statement.
    for (let at = 0; at < MAX_CALENDARS; at += 10)
      await f.db.insert(calendar).values(
        Array.from({ length: Math.min(10, MAX_CALENDARS - at) }, (_, index) => ({
          id: crypto.randomUUID(),
          organizationId: f.orgId,
          name: `Calendar ${at + index}`,
          color: "blue",
          position: at + index + 1,
          createdAt: 1,
        })),
      );
    const refused = await f.call("/api/calendars", "POST", {
      id: crypto.randomUUID(),
      name: "One more",
      color: "blue",
    });
    assert.equal(refused.status, 409);
    assert.match(await refused.text(), /at most 20 calendars/);
  } finally {
    await f.t.dispose();
  }
});
