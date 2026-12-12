import { createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import {
  getReminderSettings,
  listUpcomingReminders,
  putReminderSettings,
  type ReminderSettings,
  type UpcomingReminder,
} from "../contracts/calendar-reminders.ts";

export interface ReminderTimers {
  now(): number;
  set(task: () => void, delay: number): unknown;
  clear(handle: unknown): void;
}
const systemTimers: ReminderTimers = {
  now: () => Date.now(),
  set: (task, delay) => setTimeout(task, delay),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
/** How often the open app re-reads the reminders due in the next day. */
export const REMINDER_REFRESH_MS = 5 * 60_000;
/** A reminder for an event that started this long ago is no longer shown. */
const STALE_MS = 15 * 60_000;
const keyOf = (reminder: UpcomingReminder) =>
  `${reminder.eventId}:${reminder.offset}:${reminder.dueAt}`;

/**
 * Calendar reminders in the open app (ADR 0239): this person's reminder choices
 * and the notices that are due now. The server lists what is due within a day;
 * the model shows each one at its instant. Everything belongs to one
 * account-and-workspace scope and is dropped when that changes.
 */
export const EventRemindersModel = createModel(
  (api: ApiClient, scope: ReadonlySignal<string | null>, timers: ReminderTimers = systemTimers) => {
    const settings = signal<ReminderSettings | null>(null),
      due = signal<UpcomingReminder[]>([]),
      busy = signal(false),
      error = signal<string | null>(null);
    let generation = 0,
      inflight: AbortController | null = null,
      refreshTimer: unknown = null;
    const pending = new Map<string, unknown>(),
      shown = new Set<string>();

    function clearTimers() {
      for (const handle of pending.values()) timers.clear(handle);
      pending.clear();
      if (refreshTimer !== null) timers.clear(refreshTimer);
      refreshTimer = null;
    }
    function show(reminder: UpcomingReminder) {
      const key = keyOf(reminder);
      pending.delete(key);
      if (shown.has(key) || timers.now() - Date.parse(reminder.start) > STALE_MS) return;
      shown.add(key);
      due.value = [...due.peek(), reminder];
    }
    function plan(reminders: UpcomingReminder[]) {
      const wanted = new Map(reminders.map((reminder) => [keyOf(reminder), reminder]));
      for (const [key, handle] of pending)
        if (!wanted.has(key)) {
          timers.clear(handle);
          pending.delete(key);
        }
      // A moved or removed event's notice leaves; one already dismissed stays dismissed.
      for (const [key, reminder] of wanted) {
        if (pending.has(key) || shown.has(key)) continue;
        const delay = Date.parse(reminder.dueAt) - timers.now();
        if (delay <= 0) show(reminder);
        else
          pending.set(
            key,
            timers.set(() => show(reminder), delay),
          );
      }
    }
    async function refresh() {
      const current = scope.peek(),
        version = ++generation;
      inflight?.abort();
      if (!current) return;
      const controller = new AbortController();
      inflight = controller;
      const live = () => version === generation && scope.peek() === current;
      try {
        const [loaded, upcoming] = await Promise.all([
          api.call(getReminderSettings, { signal: controller.signal, isCurrent: live }),
          api.call(listUpcomingReminders, { signal: controller.signal, isCurrent: live }),
        ]);
        if (!live()) return;
        settings.value = loaded.settings;
        plan(loaded.settings.inApp ? upcoming.reminders : []);
        error.value = null;
      } catch (caught) {
        // Reminders are a background read: a failed refresh keeps what is planned.
        if (live() && !controller.signal.aborted && !settings.peek())
          error.value = errorMessage(caught);
      }
    }
    function schedule() {
      if (refreshTimer !== null) timers.clear(refreshTimer);
      refreshTimer = timers.set(() => {
        refreshTimer = null;
        if (!scope.peek()) return;
        void refresh();
        schedule();
      }, REMINDER_REFRESH_MS);
    }
    effect(() => {
      void scope.value;
      generation++;
      inflight?.abort();
      clearTimers();
      shown.clear();
      settings.value = null;
      due.value = [];
      error.value = null;
      if (scope.peek()) {
        void refresh();
        schedule();
      }
      return () => {
        generation++;
        inflight?.abort();
        clearTimers();
      };
    });

    return {
      /** This person's choices; null until loaded. */
      settings,
      /** Reminders whose moment has come and that were not dismissed. */
      due,
      busy,
      error,
      refresh,
      dismiss(reminder: UpcomingReminder) {
        const key = keyOf(reminder);
        due.value = due.peek().filter((item) => keyOf(item) !== key);
      },
      async save(next: ReminderSettings) {
        const current = scope.peek();
        if (!current || busy.peek()) return false;
        busy.value = true;
        error.value = null;
        try {
          const saved = await api.call(putReminderSettings, { body: next });
          if (scope.peek() !== current) return false;
          settings.value = saved.settings;
          if (!saved.settings.inApp) {
            plan([]);
            due.value = [];
          } else void refresh();
          return true;
        } catch (caught) {
          if (scope.peek() === current) error.value = errorMessage(caught);
          return false;
        } finally {
          busy.value = false;
        }
      },
    };
  },
);
export type EventRemindersModel = InstanceType<typeof EventRemindersModel>;
