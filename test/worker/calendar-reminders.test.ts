import assert from "node:assert/strict";
import { test } from "node:test";
import { eventSchema } from "../../src/core/contracts/mail.ts";
import {
  getReminderSettings,
  listUpcomingReminders,
} from "../../src/core/contracts/calendar-reminders.ts";
import { eventCreationResult } from "../../src/core/contracts/event-creations.ts";
import { REMINDER_DAILY_LIMIT, dispatchDueReminders } from "../../src/worker/calendar-reminders.ts";
import type { OutgoingEmail } from "../../src/worker/email/index.ts";
import { listDevPushes, pushPayloadSchema } from "../../src/core/contracts/push.ts";
import { createTestApp } from "../support/app.ts";
import { testPushDevice } from "../support/web-push.ts";

const MINUTE = 60_000;
// A fixed future moment keeps every due instant independent of the wall clock.
const T0 = Date.parse("2031-05-06T08:00:00.000Z");
const at = (ms: number) => new Date(ms).toISOString();
const event = (startMs: number, extra: Record<string, unknown> = {}) => ({
  title: "Planning with Ada",
  start: at(startMs),
  end: at(startMs + 60 * MINUTE),
  timezone: "Europe/Brussels",
  location: "Studio 4",
  attendees: "",
  sourceMailId: null,
  ...extra,
});

async function setup() {
  const t = await createTestApp();
  const owner = await t.signUp("reminder-owner@example.test"),
    other = await t.signUp("reminder-other@example.test");
  const call = (path: string, method = "GET", body?: unknown, cookie = owner.cookie) =>
    t.request(path, {
      cookie,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  for (const cookie of [owner.cookie, other.cookie])
    assert.equal((await call("/api/mailboxes", "GET", undefined, cookie)).status, 200);
  await t.env.DB.prepare("UPDATE user SET email_verified=1").run();
  const sent: OutgoingEmail[] = [];
  const sender = {
    provider: "test",
    send: async (message: OutgoingEmail) => void sent.push(message),
  };
  const sweep = (now: number) => dispatchDueReminders(t.env, { now, log: t.log, sender });
  const create = async (body: unknown, cookie = owner.cookie) => {
    const response = await call("/api/events", "POST", body, cookie);
    assert.equal(response.status, 201);
    return eventSchema.parse(((await response.json()) as { event: unknown }).event);
  };
  const read = async (id: string) =>
    eventSchema.parse(
      ((await (await call(`/api/events/${id}`)).json()) as { event: unknown }).event,
    );
  const rows = async (id: string) =>
    (
      await t.env.DB.prepare(
        "SELECT offset_minutes AS offset,fire_at AS fireAt,fired_start AS firedStart FROM calendar_event_reminder WHERE event_id=? ORDER BY offset_minutes",
      )
        .bind(id)
        .all<{ offset: number; fireAt: string | null; firedStart: string | null }>()
    ).results;
  return { t, owner, other, call, sent, sweep, create, read, rows };
}
// Due instants are computed against the real clock when an event is saved, so
// tests place events far in the future and pass the sweep its own `now`.

test("reminders are validated, owned by the workspace and returned with the event", async () => {
  const f = await setup();
  try {
    const created = await f.create(event(T0, { reminders: [60, 10, 10] }));
    assert.deepEqual(created.reminders, [10, 60]);
    assert.deepEqual((await f.read(created.id)).reminders, [10, 60]);
    const page = (await (await f.call("/api/events")).json()) as { events: unknown[] };
    assert.deepEqual(eventSchema.parse(page.events[0]).reminders, [10, 60]);
    assert.deepEqual(await f.rows(created.id), [
      { offset: 10, fireAt: at(T0 - 10 * MINUTE), firedStart: null },
      { offset: 60, fireAt: at(T0 - 60 * MINUTE), firedStart: null },
    ]);
    // Omitted means none; unknown offsets and too many are refused.
    assert.deepEqual((await f.create(event(T0))).reminders, []);
    for (const reminders of [[7], [-10], [0, 5, 10, 30, 60, 1440], "10", [1.5]])
      assert.equal((await f.call("/api/events", "POST", event(T0, { reminders }))).status, 422);
    // Another workspace can neither read nor change the event or its reminders.
    for (const method of ["GET", "PUT", "DELETE"])
      assert.equal(
        (
          await f.call(
            `/api/events/${created.id}`,
            method,
            method === "PUT" ? event(T0, { reminders: [], revision: 0 }) : undefined,
            f.other.cookie,
          )
        ).status,
        404,
      );
    assert.equal((await f.rows(created.id)).length, 2);
    assert.equal((await f.call("/api/calendar/reminders", "GET", undefined, "")).status, 401);
    assert.deepEqual(
      listUpcomingReminders.response.parse(
        await (await f.call("/api/calendar/reminders", "GET", undefined, f.other.cookie)).json(),
      ).reminders,
      [],
    );
  } finally {
    await f.t.dispose();
  }
});

test("a due reminder is emailed once, to the person's own address, without logging its content", async () => {
  const f = await setup();
  try {
    const created = await f.create(event(T0, { reminders: [10] }));
    const due = T0 - 10 * MINUTE;
    // Nothing is due yet: the sweep reads and writes nothing.
    assert.deepEqual(await f.sweep(due - 1000), {
      claimed: 0,
      sent: 0,
      missed: 0,
      capped: 0,
      failed: 0,
    });
    assert.equal(f.sent.length, 0);
    // Two overlapping sweeps: exactly one claims and sends.
    const [first, second] = await Promise.all([f.sweep(due + 1000), f.sweep(due + 1000)]);
    assert.equal(first.claimed + second.claimed, 1);
    assert.equal(first.sent + second.sent, 1);
    assert.equal(f.sent.length, 1);
    const [message] = f.sent;
    assert.equal(message!.to, "reminder-owner@example.test");
    assert.equal(message!.template, "event-reminder");
    assert.equal(message!.subject, "Reminder: Planning with Ada");
    assert.match(message!.text, /Tue, 6 May 2031, 10:00 \(Europe\/Brussels\)/);
    assert.match(message!.text, /Studio 4/);
    assert.match(message!.text, /10 minutes before/);
    assert.match(message!.text, /\/app\?view=calendar/);
    // The other workspace's person is never told.
    assert.ok(f.sent.every((item) => item.to !== "reminder-other@example.test"));
    assert.deepEqual(await f.rows(created.id), [{ offset: 10, fireAt: null, firedStart: at(T0) }]);
    assert.equal((await f.sweep(due + 2 * MINUTE)).claimed, 0);
    assert.equal(f.sent.length, 1);
    const logged = JSON.stringify(f.t.logs);
    for (const secret of ["Planning with Ada", "Studio 4", "reminder-owner@example.test"])
      assert.ok(!logged.includes(secret), secret);
  } finally {
    await f.t.dispose();
  }
});

test("moving an event re-plans its reminders; other edits never fire one twice", async () => {
  const f = await setup();
  try {
    const created = await f.create(event(T0, { reminders: [10] }));
    // Moved an hour later before anything fired: the old instant is no longer due.
    const moved = await f.call(
      `/api/events/${created.id}`,
      "PUT",
      event(T0 + 60 * MINUTE, { revision: 0 }),
    );
    assert.equal(moved.status, 200);
    assert.deepEqual(
      eventSchema.parse(((await moved.json()) as { event: unknown }).event).reminders,
      [10],
    );
    assert.deepEqual(await f.rows(created.id), [
      { offset: 10, fireAt: at(T0 + 50 * MINUTE), firedStart: null },
    ]);
    assert.equal((await f.sweep(T0 - 9 * MINUTE)).claimed, 0);
    assert.equal((await f.sweep(T0 + 51 * MINUTE)).sent, 1);
    // A title edit keeps the start: the fired reminder stays fired.
    const renamed = await f.call(
      `/api/events/${created.id}`,
      "PUT",
      event(T0 + 60 * MINUTE, { title: "Renamed", revision: 1, reminders: [10] }),
    );
    assert.equal(renamed.status, 200);
    assert.deepEqual(await f.rows(created.id), [
      { offset: 10, fireAt: null, firedStart: at(T0 + 60 * MINUTE) },
    ]);
    // A stale edit changes neither the event nor its reminders.
    const stale = await f.call(
      `/api/events/${created.id}`,
      "PUT",
      event(T0 + 5 * 60 * MINUTE, { revision: 0, reminders: [0, 60] }),
    );
    assert.equal(stale.status, 409);
    assert.deepEqual(await f.rows(created.id), [
      { offset: 10, fireAt: null, firedStart: at(T0 + 60 * MINUTE) },
    ]);
    // Moving it again arms the reminder for the new start; changing the set replaces rows.
    const again = await f.call(
      `/api/events/${created.id}`,
      "PUT",
      event(T0 + 3 * 60 * MINUTE, { revision: 2, reminders: [10, 30] }),
    );
    assert.equal(again.status, 200);
    assert.deepEqual(await f.rows(created.id), [
      { offset: 10, fireAt: at(T0 + 170 * MINUTE), firedStart: at(T0 + 60 * MINUTE) },
      { offset: 30, fireAt: at(T0 + 150 * MINUTE), firedStart: null },
    ]);
    const cleared = await f.call(
      `/api/events/${created.id}`,
      "PUT",
      event(T0 + 3 * 60 * MINUTE, { revision: 3, reminders: [] }),
    );
    assert.equal(cleared.status, 200);
    assert.deepEqual(await f.rows(created.id), []);
    assert.equal(f.sent.length, 1);
  } finally {
    await f.t.dispose();
  }
});

test("removed events, late sweeps, opt-outs, unverified and suspended people get no reminder mail", async () => {
  const f = await setup();
  try {
    const removed = await f.create(event(T0, { reminders: [10] }));
    assert.equal((await f.call(`/api/events/${removed.id}`, "DELETE")).status, 200);
    assert.deepEqual(await f.rows(removed.id), []);
    assert.equal((await f.sweep(T0)).claimed, 0);

    // Found more than the grace period late (an outage or a restore): cleared unsent.
    const late = await f.create(event(T0, { reminders: [10] }));
    assert.deepEqual(await f.sweep(T0 + 6 * MINUTE), {
      claimed: 1,
      sent: 0,
      missed: 1,
      capped: 0,
      failed: 0,
    });
    assert.equal((await f.rows(late.id))[0]!.fireAt, null);

    // Reminder email turned off by the person.
    const settings = await f.call("/api/calendar/reminder-settings", "PUT", {
      inApp: true,
      email: false,
      defaultReminders: [30, 0],
    });
    assert.equal(settings.status, 200);
    assert.deepEqual(getReminderSettings.response.parse(await settings.json()).settings, {
      inApp: true,
      email: false,
      defaultReminders: [0, 30],
    });
    await f.create(event(T0 + 24 * 60 * MINUTE, { reminders: [0] }));
    assert.deepEqual((await f.sweep(T0 + 24 * 60 * MINUTE + 1000)).claimed, 1);
    assert.equal(f.sent.length, 0);

    // The other person: unverified, then suspended.
    const mine = await f.create(event(T0, { reminders: [0] }), f.other.cookie);
    await f.t.env.DB.prepare("UPDATE user SET email_verified=0 WHERE email=?")
      .bind("reminder-other@example.test")
      .run();
    assert.equal((await f.sweep(T0 + 1000)).sent, 0);
    await f.t.env.DB.prepare("UPDATE user SET email_verified=1").run();
    const user = await f.t.env.DB.prepare("SELECT id FROM user WHERE email=?")
      .bind("reminder-other@example.test")
      .first<{ id: string }>();
    await f.t.env.DB.prepare(
      "INSERT INTO operator_restriction(id,kind,subject_id,reason,started_at) VALUES(?,'account_suspension',?,'ticket 1',?)",
    )
      .bind(crypto.randomUUID(), user!.id, Date.now())
      .run();
    // Arm the row directly: the sweep itself must skip a suspended account.
    await f.t.env.DB.prepare("UPDATE calendar_event_reminder SET fire_at=? WHERE event_id=?")
      .bind(at(T0 + 3 * 60 * MINUTE), mine.id)
      .run();
    assert.equal((await f.sweep(T0 + 3 * 60 * MINUTE + 1000)).claimed, 1);
    assert.equal(f.sent.length, 0);
  } finally {
    await f.t.dispose();
  }
});

test("a workspace's reminder mail is bounded per day and a provider failure is not retried", async () => {
  const f = await setup();
  try {
    const first = await f.create(event(T0, { reminders: [0] }));
    const org = await f.t.env.DB.prepare(
      "SELECT organization_id AS id FROM calendar_event WHERE id=?",
    )
      .bind(first.id)
      .first<{ id: string }>();
    // Fill the day's allowance with already-fired rows on other events.
    const filler = await f.create(event(T0 - 3 * 60 * MINUTE));
    for (let index = 0; index < REMINDER_DAILY_LIMIT; index++)
      await f.t.env.DB.prepare(
        "INSERT INTO calendar_event(id,organization_id,title,starts_at,ends_at,timezone) VALUES(?,?,?,?,?,?)",
      )
        .bind(`fill-${index}`, org!.id, "Filler", at(T0), at(T0 + MINUTE), "UTC")
        .run()
        .then(() =>
          f.t.env.DB.prepare(
            "INSERT INTO calendar_event_reminder(id,organization_id,event_id,offset_minutes,fired_start,fired_at) VALUES(?,?,?,0,?,?)",
          )
            .bind(`fill-r-${index}`, org!.id, `fill-${index}`, at(T0), T0 - MINUTE)
            .run(),
        );
    assert.ok(filler.id);
    const capped = await f.sweep(T0 + 1000);
    assert.deepEqual([capped.claimed, capped.capped, capped.sent], [1, 1, 0]);
    assert.equal(f.sent.length, 0);

    // A failing provider: the reminder is claimed, the failure logged, nothing resent.
    await f.t.env.DB.prepare("DELETE FROM calendar_event WHERE id LIKE 'fill-%'").run();
    const failing = await f.create(event(T0 + 60 * MINUTE, { reminders: [0] }));
    const result = await dispatchDueReminders(f.t.env, {
      now: T0 + 60 * MINUTE + 1000,
      log: f.t.log,
      sender: {
        provider: "test",
        send: async () => {
          throw new Error("provider said: Planning with Ada to reminder-owner@example.test");
        },
      },
    });
    assert.deepEqual([result.claimed, result.failed, result.sent], [1, 1, 0]);
    assert.equal((await f.rows(failing.id))[0]!.fireAt, null);
    assert.equal((await f.sweep(T0 + 62 * MINUTE)).claimed, 0);
    const failure = f.t.logs.filter((record) => record.event === "calendar.reminder_email_failed");
    assert.equal(failure.length, 1);
    const logged = JSON.stringify(f.t.logs);
    assert.ok(!logged.includes("Planning with Ada"));
    assert.ok(!logged.includes("reminder-owner@example.test"));
  } finally {
    await f.t.dispose();
  }
});

test("the open app reads reminders due soon unless the person turned them off", async () => {
  const f = await setup();
  try {
    const soon = Date.now() + 30 * MINUTE;
    const created = await f.create(event(soon, { reminders: [10, 1440] }));
    await f.create(event(Date.now() + 3 * 24 * 60 * MINUTE, { reminders: [10] }));
    const upcoming = async () =>
      listUpcomingReminders.response.parse(await (await f.call("/api/calendar/reminders")).json())
        .reminders;
    const list = await upcoming();
    // Only the 10-minute reminder of the first event is within a day and still pending.
    assert.equal(list.length, 1);
    assert.deepEqual(
      { ...list[0] },
      {
        eventId: created.id,
        title: "Planning with Ada",
        start: at(soon),
        end: at(soon + 60 * MINUTE),
        timezone: "Europe/Brussels",
        location: "Studio 4",
        offset: 10,
        dueAt: at(soon - 10 * MINUTE),
      },
    );
    // The day-before reminder of an event 30 minutes away has already passed: never armed.
    assert.equal((await f.rows(created.id))[1]!.fireAt, null);
    const off = await f.call("/api/calendar/reminder-settings", "PUT", {
      inApp: false,
      email: true,
      defaultReminders: [],
    });
    assert.equal(off.status, 200);
    assert.deepEqual(await upcoming(), []);
    assert.equal(
      (await f.call("/api/calendar/reminder-settings", "PUT", { inApp: true, email: true })).status,
      422,
    );
    // Settings are per person: the other workspace's person still has the defaults.
    assert.deepEqual(
      getReminderSettings.response.parse(
        await (
          await f.call("/api/calendar/reminder-settings", "GET", undefined, f.other.cookie)
        ).json(),
      ).settings,
      { inApp: true, email: true, defaultReminders: [10] },
    );
  } finally {
    await f.t.dispose();
  }
});

test("a saved event creation carries its reminders and an exact replay adds none", async () => {
  const f = await setup();
  try {
    const id = crypto.randomUUID(),
      body = event(T0, { reminders: [60, 10] });
    const save = async () => {
      const response = await f.call(`/api/event-creations/${id}`, "PUT", body);
      assert.equal(response.status, 200);
      return eventCreationResult.parse(await response.json());
    };
    const first = await save();
    assert.deepEqual(first.event?.reminders, [10, 60]);
    assert.deepEqual(first.creation.input.reminders, [10, 60]);
    const replay = await save();
    assert.equal(replay.event?.id, first.event?.id);
    assert.equal((await f.rows(first.event!.id)).length, 2);
    // The same request with other reminders is a different request.
    assert.equal(
      (await f.call(`/api/event-creations/${id}`, "PUT", event(T0, { reminders: [10] }))).status,
      409,
    );
    // A request without reminders keeps its original wire form (older clients, erased receipts).
    const plain = crypto.randomUUID();
    const response = await f.call(`/api/event-creations/${plain}`, "PUT", event(T0));
    const saved = eventCreationResult.parse(await response.json());
    assert.equal("reminders" in saved.creation.input, false);
    assert.deepEqual(saved.event?.reminders, []);
  } finally {
    await f.t.dispose();
  }
});

test("subscribed devices get the reminder unless the person turned reminders in senlo off", async () => {
  const f = await setup();
  try {
    const device = await testPushDevice();
    assert.equal((await f.call("/api/push/subscription", "PUT", device.input)).status, 200);
    const pushes = async () =>
      listDevPushes.response.parse(await (await f.call("/api/dev/push")).json()).notifications;
    const created = await f.create(event(T0, { reminders: [10] }));
    assert.equal((await f.sweep(T0 - 10 * MINUTE + 1000)).sent, 1);
    const [push] = await pushes();
    assert.deepEqual(pushPayloadSchema.parse(push!.payload), {
      v: 1,
      title: "Planning with Ada",
      body: "Tue, 6 May 2031, 10:00 (Europe/Brussels) · Studio 4",
      url: push!.payload.url,
      tag: `reminder:${created.id}:10`,
    });
    assert.match(push!.payload.url, /^\/app\?workspace=[^&]+&view=calendar$/);
    // In-app reminders off: no push, while email stays this person's separate choice.
    assert.equal(
      (
        await f.call("/api/calendar/reminder-settings", "PUT", {
          inApp: false,
          email: true,
          defaultReminders: [],
        })
      ).status,
      200,
    );
    await f.create(event(T0 + 60 * MINUTE, { reminders: [0] }));
    assert.equal((await f.sweep(T0 + 60 * MINUTE + 1000)).sent, 1);
    assert.equal((await pushes()).length, 1);
    const logged = JSON.stringify(f.t.logs);
    assert.ok(!logged.includes("Planning with Ada"));
    assert.ok(!logged.includes(device.input.endpoint));
  } finally {
    await f.t.dispose();
  }
});

test("a repeating event is reminded once per occurrence, and not for a removed one", async () => {
  const f = await setup();
  try {
    const DAY = 24 * 60 * MINUTE;
    const created = await f.create(event(T0, { reminders: [10], recurrence: "FREQ=DAILY" }));
    const due = (day: number) => T0 + day * DAY - 10 * MINUTE;
    assert.deepEqual(await f.rows(created.id), [
      { offset: 10, fireAt: at(due(0)), firedStart: null },
    ]);
    // The first occurrence fires and the next one is planned in the same claim.
    const [first, overlap] = await Promise.all([f.sweep(due(0) + 1000), f.sweep(due(0) + 1000)]);
    assert.equal(first.sent + overlap.sent, 1);
    assert.deepEqual(await f.rows(created.id), [
      { offset: 10, fireAt: at(due(1)), firedStart: at(T0) },
    ]);
    assert.equal((await f.sweep(due(0) + 5 * MINUTE)).claimed, 0);
    // The second occurrence: its own date in the mail, exactly once.
    assert.equal((await f.sweep(due(1) + 1000)).sent, 1);
    assert.equal(f.sent.length, 2);
    assert.match(f.sent[1]!.text, /Wed, 7 May 2031, 10:00/);
    assert.equal((await f.sweep(due(1) + 2000)).claimed, 0);
    // Remove the third occurrence: its reminder is claimed without being sent,
    // and the fourth is planned.
    const page = (await (
      await f.call(`/api/events?start=${at(T0 + 2 * DAY - 1)}&end=${at(T0 + 2 * DAY + 1)}`)
    ).json()) as { events: { id: string }[] };
    const third = page.events.find((item) => item.id.startsWith(`${created.id}~`));
    assert.ok(third);
    assert.equal((await f.call(`/api/events/${third.id}`, "DELETE")).status, 200);
    const skipped = await f.sweep(due(2) + 1000);
    assert.deepEqual([skipped.claimed, skipped.sent], [1, 0]);
    assert.equal(f.sent.length, 2);
    assert.equal((await f.rows(created.id))[0]!.fireAt, at(due(3)));
    assert.equal((await f.sweep(due(3) + 1000)).sent, 1);
    assert.match(f.sent[2]!.text, /Fri, 9 May 2031, 10:00/);
    // A sweep that comes hours late drops that occurrence's reminder but plans the next.
    const late = await f.sweep(due(4) + 3 * 60 * MINUTE);
    assert.deepEqual([late.claimed, late.missed, late.sent], [1, 1, 0]);
    assert.equal((await f.rows(created.id))[0]!.fireAt, at(due(5)));
  } finally {
    await f.t.dispose();
  }
});

test("a repeating event whose first occurrence has passed is planned by the sweep, and the app shows the occurrence", async () => {
  const f = await setup();
  try {
    const DAY = 24 * 60 * MINUTE,
      // Occurrences are computed to the second.
      now = Math.floor(Date.now() / 1000) * 1000,
      // Started three days ago, 30 minutes from now each day.
      start = now - 3 * DAY + 30 * MINUTE;
    const created = await f.create(event(start, { reminders: [10], recurrence: "FREQ=DAILY" }));
    // Nothing is planned at save: the first occurrence's moment is long past.
    assert.equal((await f.rows(created.id))[0]!.fireAt, null);
    const planned = await f.sweep(now);
    assert.deepEqual([planned.claimed, planned.sent], [0, 0]);
    assert.equal((await f.rows(created.id))[0]!.fireAt, at(start + 3 * DAY - 10 * MINUTE));
    // Planning again changes nothing, and writes nothing once planned.
    await f.sweep(now + 1000);
    assert.equal((await f.rows(created.id))[0]!.fireAt, at(start + 3 * DAY - 10 * MINUTE));
    const upcoming = listUpcomingReminders.response.parse(
      await (await f.call("/api/calendar/reminders")).json(),
    ).reminders;
    assert.equal(upcoming.length, 1);
    assert.equal(upcoming[0]!.start, at(start + 3 * DAY));
    assert.equal(upcoming[0]!.dueAt, at(start + 3 * DAY - 10 * MINUTE));
    // A series that has ended is never planned again.
    const ended = await f.create(
      event(now - 10 * DAY, { reminders: [10], recurrence: "FREQ=DAILY;COUNT=2" }),
    );
    await f.sweep(now + 2000);
    assert.equal((await f.rows(ended.id))[0]!.fireAt, null);
  } finally {
    await f.t.dispose();
  }
});
