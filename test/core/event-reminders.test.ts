import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import type { ApiClient } from "../../src/core/api/client.ts";
import {
  getReminderSettings,
  listUpcomingReminders,
  putReminderSettings,
  type ReminderSettings,
  type UpcomingReminder,
} from "../../src/core/contracts/calendar-reminders.ts";
import {
  EventRemindersModel,
  REMINDER_REFRESH_MS,
  type ReminderTimers,
} from "../../src/core/models/event-reminders.ts";

const T0 = Date.parse("2031-05-06T08:00:00.000Z");
const at = (ms: number) => new Date(ms).toISOString();
const reminder = (id: string, startMs: number, offset: number): UpcomingReminder => ({
  eventId: id,
  title: `Event ${id}`,
  start: at(startMs),
  end: at(startMs + 3_600_000),
  timezone: "UTC",
  location: "",
  offset,
  dueAt: at(startMs - offset * 60_000),
});

function fixture() {
  let now = T0,
    nextHandle = 0;
  const tasks = new Map<number, { at: number; task: () => void }>();
  const timers: ReminderTimers = {
    now: () => now,
    set: (task, delay) => {
      tasks.set(++nextHandle, { at: now + delay, task });
      return nextHandle;
    },
    clear: (handle) => void tasks.delete(handle as number),
  };
  const server = {
    settings: { inApp: true, email: true, defaultReminders: [10] } as ReminderSettings,
    upcoming: [] as UpcomingReminder[],
    saves: [] as ReminderSettings[],
    fail: false,
  };
  const api = {
    call: async (endpoint: unknown, input?: { body?: ReminderSettings }) => {
      if (server.fail) throw new Error("offline");
      if (endpoint === getReminderSettings) return { settings: server.settings };
      if (endpoint === listUpcomingReminders) return { reminders: server.upcoming };
      if (endpoint === putReminderSettings) {
        server.saves.push(input!.body!);
        server.settings = input!.body!;
        return { settings: server.settings };
      }
      throw new Error("unexpected endpoint");
    },
  } as unknown as ApiClient;
  const scope = signal<string | null>("user:workspace");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** Moves the clock, running every timer that comes due on the way. */
  const advance = async (ms: number) => {
    const target = now + ms;
    for (;;) {
      const next = [...tasks.entries()]
        .filter(([, item]) => item.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      tasks.delete(next[0]);
      now = next[1].at;
      next[1].task();
      await settle();
    }
    now = target;
  };
  return { timers, server, api, scope, settle, advance };
}

test("a reminder appears at its instant, once, and can be dismissed", async () => {
  const f = fixture();
  f.server.upcoming = [reminder("a", T0 + 30 * 60_000, 10), reminder("b", T0 + 5 * 60_000, 10)];
  const model = new EventRemindersModel(f.api, f.scope, f.timers);
  await f.settle();
  assert.deepEqual(model.settings.value, f.server.settings);
  // "b" was due five minutes before its start, which is already now-or-past: shown at once.
  assert.deepEqual(
    model.due.value.map((item) => item.eventId),
    ["b"],
  );
  await f.advance(19 * 60_000);
  assert.equal(model.due.value.length, 1);
  await f.advance(60_000);
  assert.deepEqual(
    model.due.value.map((item) => item.eventId),
    ["b", "a"],
  );
  model.dismiss(model.due.value[0]!);
  assert.deepEqual(
    model.due.value.map((item) => item.eventId),
    ["a"],
  );
  // The periodic refresh lists the same reminders again: neither returns.
  await f.advance(REMINDER_REFRESH_MS);
  assert.deepEqual(
    model.due.value.map((item) => item.eventId),
    ["a"],
  );
});

test("a moved or removed event's pending reminder is dropped on refresh", async () => {
  const f = fixture();
  f.server.upcoming = [reminder("a", T0 + 30 * 60_000, 10)];
  const model = new EventRemindersModel(f.api, f.scope, f.timers);
  await f.settle();
  f.server.upcoming = [reminder("a", T0 + 90 * 60_000, 10)];
  await model.refresh();
  await f.advance(25 * 60_000);
  assert.equal(model.due.value.length, 0);
  await f.advance(60 * 60_000);
  assert.deepEqual(
    model.due.value.map((item) => item.dueAt),
    [at(T0 + 80 * 60_000)],
  );
});

test("turning in-app reminders off, changing workspace or signing out clears them", async () => {
  const f = fixture();
  f.server.upcoming = [reminder("a", T0, 0), reminder("b", T0 + 30 * 60_000, 10)];
  const model = new EventRemindersModel(f.api, f.scope, f.timers);
  await f.settle();
  assert.equal(model.due.value.length, 1);
  assert.equal(await model.save({ inApp: false, email: true, defaultReminders: [0, 60] }), true);
  assert.deepEqual(f.server.saves, [{ inApp: false, email: true, defaultReminders: [0, 60] }]);
  assert.deepEqual(model.due.value, []);
  await f.advance(60 * 60_000);
  assert.deepEqual(model.due.value, []);

  f.server.settings = { inApp: true, email: true, defaultReminders: [10] };
  f.server.upcoming = [reminder("c", f.timers.now(), 0)];
  f.scope.value = "user:other-workspace";
  assert.equal(model.settings.value, null);
  await f.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(model.due.peek())).length, 1);
  assert.equal(JSON.stringify(model.due.peek()).includes('"eventId":"c"'), true);
  f.scope.value = null;
  assert.deepEqual(model.due.value, []);
  assert.equal(model.settings.value, null);
  assert.equal(await model.save({ inApp: true, email: true, defaultReminders: [] }), false);
});

test("a failed background refresh keeps planned reminders; a failed save reports", async () => {
  const f = fixture();
  f.server.upcoming = [reminder("a", T0 + 10 * 60_000, 5)];
  const model = new EventRemindersModel(f.api, f.scope, f.timers);
  await f.settle();
  f.server.fail = true;
  await model.refresh();
  assert.equal(model.error.value, null);
  await f.advance(5 * 60_000);
  assert.equal(model.due.value.length, 1);
  assert.equal(await model.save({ inApp: true, email: false, defaultReminders: [] }), false);
  assert.match(model.error.value ?? "", /./);
  assert.equal(model.settings.value?.email, true);
});
