import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import {
  createCalendar,
  createCalendarFeed,
  listCalendarFeeds,
  removeCalendarFeed,
  type CalendarFeed,
  exportCalendar,
  importCalendar,
  type CalendarImportResult,
  DEFAULT_CALENDAR_COLOR,
  DEFAULT_CALENDAR_ID,
  DEFAULT_CALENDAR_NAME,
  listCalendars,
  removeCalendar,
  setCalendarHidden,
  updateCalendar,
  type Calendar,
  type CalendarColor,
} from "../contracts/calendars.ts";

const BUILT_IN: Calendar = {
  id: DEFAULT_CALENDAR_ID,
  name: DEFAULT_CALENDAR_NAME,
  color: DEFAULT_CALENDAR_COLOR,
  isDefault: true,
  revision: 0,
  hidden: false,
};

/**
 * The workspace's calendars and this person's choice of which to show
 * (ADR 0237). Everything belongs to one account-and-workspace scope and is
 * dropped when that changes. Until the list has loaded, only the built-in
 * calendar is known and nothing is hidden.
 */
export const CalendarsModel = createModel(
  (
    api: ApiClient,
    scope: ReadonlySignal<string | null>,
    newId: () => string = () => crypto.randomUUID(),
  ) => {
    const calendars = signal<Calendar[]>([BUILT_IN]),
      canManage = signal(false),
      /** Calendars this person has a subscription address for (ADR 0238). */
      feeds = signal<CalendarFeed[]>([]),
      loaded = signal(false),
      busy = signal(false),
      error = signal<string | null>(null),
      notice = signal("");
    // `generation` changes only with the scope; `reads` orders list reads, so a
    // refresh after a failed change never looks like a scope change.
    let generation = 0,
      reads = 0;
    /** A create whose reply was lost is retried under the same id. */
    let pendingCreate: { id: string; name: string; color: CalendarColor } | null = null;
    const hidden = computed(
      () => new Set(calendars.value.filter((item) => item.hidden).map((item) => item.id)),
    );
    const byId = computed(() => new Map(calendars.value.map((item) => [item.id, item])));

    /** `keepError` leaves a failure's message in place while the list refreshes. */
    async function load(keepError = false) {
      const current = scope.peek(),
        version = generation,
        read = ++reads;
      if (!current) return;
      const live = () => version === generation && read === reads && scope.peek() === current;
      try {
        const [page, subscribed] = await Promise.all([
          api.call(listCalendars, { isCurrent: live }),
          api.call(listCalendarFeeds, { isCurrent: live }),
        ]);
        if (!live()) return;
        feeds.value = subscribed.feeds;
        calendars.value = page.calendars;
        canManage.value = page.canManage;
        loaded.value = true;
        if (!keepError) error.value = null;
      } catch (caught) {
        if (live()) error.value = errorMessage(caught);
      }
    }
    effect(() => {
      void scope.value;
      generation++;
      calendars.value = [BUILT_IN];
      feeds.value = [];
      canManage.value = false;
      loaded.value = false;
      busy.value = false;
      error.value = null;
      notice.value = "";
      pendingCreate = null;
      if (scope.peek()) void load();
    });
    async function change(task: (live: () => boolean) => Promise<void>) {
      const current = scope.peek(),
        version = generation;
      if (busy.peek() || !current) return false;
      const live = () => version === generation && scope.peek() === current;
      busy.value = true;
      error.value = null;
      notice.value = "";
      try {
        await task(live);
        return live();
      } catch (caught) {
        if (live()) {
          error.value = errorMessage(caught);
          // Show what is saved now, so the next attempt starts from it.
          void load(true);
        }
        return false;
      } finally {
        if (version === generation) busy.value = false;
      }
    }
    return {
      calendars,
      feeds,
      canManage,
      loaded,
      busy,
      error,
      notice,
      /** Ids of the calendars this person hid. */
      hidden,
      load: () => load(),
      /** Clears the last message, when a dialog opens on a fresh task. */
      dismiss() {
        error.value = null;
        notice.value = "";
      },
      /** The calendar of an event; an unknown id reads as the default calendar. */
      of(id: string | null | undefined) {
        return (id && byId.value.get(id)) || byId.value.get(DEFAULT_CALENDAR_ID) || BUILT_IN;
      },
      create(name: string, color: CalendarColor) {
        return change(async (live) => {
          if (!pendingCreate || pendingCreate.name !== name || pendingCreate.color !== color)
            pendingCreate = { id: newId(), name, color };
          const { calendar } = await api.call(createCalendar, {
            body: pendingCreate,
            isCurrent: live,
          });
          if (!live()) return;
          pendingCreate = null;
          calendars.value = [
            ...calendars.peek().filter((item) => item.id !== calendar.id),
            calendar,
          ];
          notice.value = "Calendar added.";
        });
      },
      update(target: Calendar, name: string, color: CalendarColor) {
        return change(async (live) => {
          const { calendar } = await api.call(updateCalendar, {
            params: { id: target.id },
            body: { name, color, revision: target.revision },
            isCurrent: live,
          });
          if (!live()) return;
          calendars.value = calendars
            .peek()
            .map((item) => (item.id === calendar.id ? calendar : item));
          notice.value = "Calendar saved.";
        });
      },
      remove(target: Calendar) {
        return change(async (live) => {
          const result = await api.call(removeCalendar, {
            params: { id: target.id },
            body: { revision: target.revision },
            isCurrent: live,
          });
          if (!live()) return;
          calendars.value = calendars.peek().filter((item) => item.id !== target.id);
          notice.value = result.movedEvents
            ? `Calendar removed. Its ${result.movedEvents === 1 ? "event is" : `${result.movedEvents} events are`} now in ${calendars.peek()[0]?.name ?? DEFAULT_CALENDAR_NAME}.`
            : "Calendar removed.";
        });
      },
      /** Creates (or replaces) this person's subscription address and returns
       * it. The address is not kept here: it is shown once. */
      async createFeed(target: Calendar) {
        let url: string | null = null;
        await change(async (live) => {
          const feed = await api.call(createCalendarFeed, {
            body: { calendarId: target.id },
            isCurrent: live,
          });
          if (!live()) return;
          url = feed.url;
          feeds.value = [
            ...feeds.peek().filter((item) => item.calendarId !== target.id),
            { calendarId: feed.calendarId, createdAt: feed.createdAt },
          ];
        });
        return url as string | null;
      },
      removeFeed(target: Calendar) {
        return change(async (live) => {
          await api.call(removeCalendarFeed, { body: { calendarId: target.id }, isCurrent: live });
          if (!live()) return;
          feeds.value = feeds.peek().filter((item) => item.calendarId !== target.id);
          notice.value = "Address removed. Apps subscribed to it stop updating.";
        });
      },
      /** Reads a calendar as `.ics` text for the caller to save as a file. */
      async exportFile(target: Calendar) {
        let file: { filename: string; ics: string; truncated: boolean } | null = null;
        await change(async (live) => {
          const result = await api.call(exportCalendar, {
            params: { id: target.id },
            isCurrent: live,
          });
          if (live()) file = result;
        });
        return file as { filename: string; ics: string; truncated: boolean } | null;
      },
      /** Reviews (stores nothing) or imports `.ics` text into a calendar. */
      async importFile(
        target: Calendar,
        input: { ics: string; zone: string; keepReminders: boolean; review: boolean },
      ) {
        let outcome: CalendarImportResult | null = null;
        await change(async (live) => {
          const result = await api.call(importCalendar, {
            params: { id: target.id },
            body: input,
            isCurrent: live,
          });
          if (live()) outcome = result;
        });
        return outcome as CalendarImportResult | null;
      },
      /** Shows or hides a calendar for this person; the list changes at once
       * and returns to the saved choice if the save fails. */
      async setHidden(target: Calendar, value: boolean) {
        const current = scope.peek(),
          version = generation;
        if (!current) return false;
        const live = () => version === generation && scope.peek() === current;
        const apply = (next: boolean) =>
          (calendars.value = calendars
            .peek()
            .map((item) => (item.id === target.id ? { ...item, hidden: next } : item)));
        apply(value);
        try {
          await api.call(setCalendarHidden, {
            params: { id: target.id },
            body: { hidden: value },
            isCurrent: live,
          });
          return live();
        } catch (caught) {
          if (live()) {
            apply(!value);
            error.value = errorMessage(caught);
          }
          return false;
        }
      },
    };
  },
);
export type CalendarsModel = InstanceType<typeof CalendarsModel>;
