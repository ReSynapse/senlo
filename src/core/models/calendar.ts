import type { SuggestedMail } from "../mail-suggestions.ts";
import { batch, computed, createModel, effect, signal } from "@preact/signals-core";
import { Temporal } from "@js-temporal/polyfill";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import * as c from "../contracts/mail.ts";
import { eventCreationInput } from "../contracts/event-creations.ts";
import { normalizeReminders } from "../calendar-reminders.ts";
import type { EventCreationModel } from "./event-creation.ts";
import type { z } from "zod";
import { type RepeatChoice, repeatChoice, repeatRule } from "./event-recurrence.ts";

export type EventScope = z.infer<typeof c.eventScope>;

export function eventLocal(instant: string, timezone: string) {
  return Temporal.Instant.from(instant)
    .toZonedDateTimeISO(timezone)
    .toPlainDateTime()
    .toString({ smallestUnit: "minute" });
}
/**
 * The `YYYY-MM` an instant falls in for a timezone. Uses Intl rather than
 * Temporal, so a mailbox can create its calendar before the web client loads
 * Temporal (only Safari still needs the polyfill download).
 */
export function monthOf(instant: string, timezone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date(instant));
  const part = (type: "year" | "month") => parts.find((item) => item.type === type)!.value;
  return `${part("year").padStart(4, "0")}-${part("month")}`;
}
export function eventInstant(
  local: string,
  timezone: string,
  disambiguation: "reject" | "earlier" | "later" = "reject",
) {
  const wall = Temporal.PlainDateTime.from(local);
  const zoned = wall.toZonedDateTime(timezone, { disambiguation });
  if (!zoned.toPlainDateTime().equals(wall))
    throw new RangeError("That time does not exist in this time zone.");
  return new Date(zoned.epochMilliseconds).toISOString();
}
function addDays(date: string, days: number) {
  return Temporal.PlainDate.from(date).add({ days }).toString();
}
export function calendarDays(month: string, timezone: string) {
  const first = Temporal.PlainDate.from(`${month}-01`);
  const start = first.subtract({ days: first.dayOfWeek - 1 });
  return Array.from({ length: 42 }, (_, i) => {
    const date = start.add({ days: i });
    return {
      date: date.toString(),
      day: date.day,
      outside: date.month !== first.month,
      start: date.toZonedDateTime(timezone).toInstant().toString(),
      end: date.add({ days: 1 }).toZonedDateTime(timezone).toInstant().toString(),
    };
  });
}
export function overlaps(event: c.CalendarEvent, start: string, end: string) {
  return Date.parse(event.end) > Date.parse(start) && Date.parse(event.start) < Date.parse(end);
}

export type CalendarView = "week" | "month";

/** The `YYYY-MM-DD` an instant falls on in a timezone; Intl only, like `monthOf`. */
export function dateOf(instant: string, timezone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(instant));
  const part = (type: "year" | "month" | "day") => parts.find((item) => item.type === type)!.value;
  return `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}`;
}
/** The Monday (ISO week start) of the week containing a `YYYY-MM-DD` date. */
export function weekStartOf(date: string) {
  const day = new Date(`${date}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}
/** Seven days from a Monday, each with its half-open instant window in `timezone`. */
export function weekDays(weekStart: string, timezone: string) {
  const first = Temporal.PlainDate.from(weekStart);
  return Array.from({ length: 7 }, (_, i) => {
    const date = first.add({ days: i });
    return {
      date: date.toString(),
      day: date.day,
      outside: false,
      start: date.toZonedDateTime(timezone).toInstant().toString(),
      end: date.add({ days: 1 }).toZonedDateTime(timezone).toInstant().toString(),
    };
  });
}

/**
 * An all-day event runs from midnight to a later midnight in its own time zone.
 * Its dates float: it covers the same dates whichever zone the calendar shows.
 */
export function isAllDay(event: Pick<c.CalendarEvent, "start" | "end" | "timezone">) {
  try {
    const start = eventLocal(event.start, event.timezone),
      end = eventLocal(event.end, event.timezone);
    return start.endsWith("T00:00") && end.endsWith("T00:00") && end > start;
  } catch {
    return false;
  }
}
/**
 * The web address to join an event at, or null: the first http(s) link in its
 * location, so a Meet, Zoom or Teams invite opens in one click. Locations come
 * from other people's invitations, so only http(s) passes.
 */
export function meetingLink(location: string | undefined) {
  const match = /\bhttps?:\/\/[^\s<>"']+/i.exec(location ?? "");
  if (!match) return null;
  const text = match[0].replace(/[.,;:!?)\]]+$/, "");
  try {
    const url = new URL(text);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}
/** Whether an all-day event covers a `YYYY-MM-DD` date (its end date is exclusive). */
export function allDayCovers(event: c.CalendarEvent, date: string) {
  return (
    eventLocal(event.start, event.timezone).slice(0, 10) <= date &&
    date < eventLocal(event.end, event.timezone).slice(0, 10)
  );
}
/** Events shown on a day: all-day ones by their floating dates, timed ones by overlap. */
export function eventsOn(
  events: readonly c.CalendarEvent[],
  day: { date: string; start: string; end: string },
) {
  return events.filter((event) =>
    isAllDay(event) ? allDayCovers(event, day.date) : overlaps(event, day.start, day.end),
  );
}

export interface TimedBlock {
  event: c.CalendarEvent;
  /** Minutes after the day's midnight, on the wall clock of the viewing zone. */
  top: number;
  /** Duration in minutes within this day, at least 15 so short events stay clickable. */
  height: number;
  lane: number;
  lanes: number;
}
/**
 * Lays out a day's timed events for a week column. Overlapping events share the
 * width in side-by-side lanes; a group widens only as far as it overlaps.
 */
export function dayBlocks(
  events: readonly c.CalendarEvent[],
  day: { start: string; end: string },
  timezone: string,
): TimedBlock[] {
  const dayStart = Date.parse(day.start),
    dayEnd = Date.parse(day.end);
  const minutes = (instant: number) => {
    const local = Temporal.Instant.fromEpochMilliseconds(instant).toZonedDateTimeISO(timezone);
    return local.hour * 60 + local.minute;
  };
  const placed = events
    .filter((event) => !isAllDay(event) && overlaps(event, day.start, day.end))
    .map((event) => {
      const start = Math.max(Date.parse(event.start), dayStart),
        end = Math.min(Date.parse(event.end), dayEnd),
        top = start === dayStart ? 0 : minutes(start),
        bottom = end === dayEnd ? 1440 : minutes(end);
      return { event, top, height: Math.max(bottom - top, 15), lane: 0, lanes: 1 };
    })
    .sort((a, b) => a.top - b.top || b.height - a.height || a.event.id.localeCompare(b.event.id));
  let group: typeof placed = [],
    groupEnd = -1;
  const close = () => {
    const lanes = Math.max(1, ...group.map((block) => block.lane + 1));
    for (const block of group) block.lanes = lanes;
    group = [];
  };
  for (const block of placed) {
    if (block.top >= groupEnd) close();
    const taken = new Set(
      group.filter((other) => other.top + other.height > block.top).map((other) => other.lane),
    );
    let lane = 0;
    while (taken.has(lane)) lane++;
    block.lane = lane;
    group.push(block);
    groupEnd = Math.max(groupEnd, block.top + block.height);
  }
  close();
  return placed;
}

export const CalendarModel = createModel(
  (
    api: ApiClient,
    initialTimezone: string,
    now = new Date().toISOString(),
    creations?: EventCreationModel,
    initialView: CalendarView = "month",
  ) => {
    const month = signal(monthOf(now, initialTimezone)),
      week = signal(weekStartOf(dateOf(now, initialTimezone))),
      view = signal<CalendarView>(initialView),
      timezone = signal(initialTimezone),
      query = signal("");
    const loadedEvents = signal<c.CalendarEvent[]>([]),
      /** Calendars this person hid; their events are loaded but not shown (ADR 0237). */
      hiddenCalendars = signal<ReadonlySet<string>>(new Set()),
      nextCursor = signal<string | null>(null),
      status = signal<"idle" | "loading" | "ready" | "error">("idle"),
      error = signal<string | null>(null),
      busy = signal(false),
      notice = signal("");
    const events = computed(() =>
      hiddenCalendars.value.size
        ? loadedEvents.value.filter(
            (event) => !hiddenCalendars.value.has(event.calendarId ?? "default"),
          )
        : loadedEvents.value,
    );
    const days = computed(() => calendarDays(month.value, timezone.value));
    const week7 = computed(() => weekDays(week.value, timezone.value));
    /** The days the current view shows; queries cover exactly this range. */
    const range = computed(() => (view.value === "week" ? week7.value : days.value));
    // The agenda lists the week in week view and the month (not the whole grid) in month view.
    const window = computed(() => {
      if (view.value === "week") return { start: week7.value[0]!.start, end: week7.value[6]!.end };
      const first = Temporal.PlainDate.from(`${month.value}-01`);
      return {
        start: first.toZonedDateTime(timezone.value).toInstant().toString(),
        end: first.add({ months: 1 }).toZonedDateTime(timezone.value).toInstant().toString(),
      };
    });
    const agenda = computed(() =>
      events.value.filter((e) => overlaps(e, window.value.start, window.value.end)),
    );
    function changeMonth(delta: number) {
      month.value = Temporal.PlainDate.from(`${month.peek()}-01`)
        .add({ months: delta })
        .toString()
        .slice(0, 7);
      notice.value = "";
      void load();
    }
    let closed = false,
      generation = 0,
      inflight: AbortController | null = null;
    effect(() => () => {
      closed = true;
      context++;
      generation++;
      inflight?.abort();
    });
    // A day of margin catches all-day events, whose dates float across time zones.
    const shift = (instant: string, days: number) =>
      new Date(Date.parse(instant) + days * 86_400_000).toISOString();
    const filters = () => ({
      start: shift(range.peek()[0]!.start, -1),
      end: shift(range.peek().at(-1)!.end, 1),
      ...(query.peek() ? { q: query.peek() } : {}),
    });
    async function load() {
      const isCurrent = captureAuthority();
      if (!isCurrent()) return;
      const version = ++generation;
      inflight?.abort();
      const controller = new AbortController();
      inflight = controller;
      status.value = "loading";
      error.value = null;
      loadedEvents.value = [];
      nextCursor.value = null;
      try {
        const page = await api.call(c.listEvents, {
          query: filters(),
          signal: controller.signal,
          isCurrent,
        });
        if (!isCurrent() || version !== generation || controller.signal.aborted) return;
        loadedEvents.value = page.events;
        nextCursor.value = page.nextCursor;
        status.value = "ready";
      } catch (caught) {
        if (isCurrent() && version === generation && !controller.signal.aborted) {
          error.value = errorMessage(caught);
          status.value = "error";
        }
      }
    }
    let context = 0,
      readGeneration = 0;
    function captureAuthority() {
      const version = context,
        creationCurrent = creations?.captureScope();
      return () => !closed && version === context && (!creationCurrent || creationCurrent());
    }
    async function mutate(task: () => Promise<unknown>) {
      const isCurrent = captureAuthority();
      if (busy.peek() || !isCurrent()) return false;
      const version = context;
      busy.value = true;
      error.value = null;
      notice.value = "";
      try {
        await task();
        return isCurrent();
      } catch (caught) {
        if (isCurrent()) error.value = errorMessage(caught);
        return false;
      } finally {
        if (version === context) busy.value = false;
      }
    }
    return {
      creations: computed(() => creations ?? null),
      captureFormScope() {
        return captureAuthority();
      },
      month,
      timezone,
      query,
      events,
      /** Sets which calendars are hidden; hidden events stay loaded. */
      hideCalendars(ids: ReadonlySet<string>) {
        hiddenCalendars.value = ids;
      },
      days,
      agenda,
      status,
      error,
      busy,
      notice,
      nextCursor,
      load,
      reset() {
        context++;
        generation++;
        inflight?.abort();
        loadedEvents.value = [];
        nextCursor.value = null;
        status.value = "idle";
        busy.value = false;
        error.value = null;
        notice.value = "";
      },
      changeMonth,
      today() {
        const now = new Date().toISOString();
        batch(() => {
          month.value = monthOf(now, timezone.peek());
          week.value = weekStartOf(dateOf(now, timezone.peek()));
          notice.value = "";
        });
        void load();
      },
      view,
      week,
      weekDays: week7,
      range,
      /** Moves the current view one week or month. */
      step(delta: number) {
        if (view.peek() === "month") return changeMonth(delta);
        week.value = Temporal.PlainDate.from(week.peek()).add({ weeks: delta }).toString();
        notice.value = "";
        void load();
      },
      /** Switches between week and month, keeping the dates in view. */
      setView(next: CalendarView) {
        if (next === view.peek()) return;
        batch(() => {
          if (next === "month") month.value = week.peek().slice(0, 7);
          else {
            const today = dateOf(new Date().toISOString(), timezone.peek());
            week.value = weekStartOf(today.startsWith(month.peek()) ? today : `${month.peek()}-01`);
          }
          view.value = next;
          notice.value = "";
        });
        void load();
      },
      /** Shows the week containing a date. */
      openDay(date: string) {
        batch(() => {
          week.value = weekStartOf(date);
          month.value = date.slice(0, 7);
          view.value = "week";
          notice.value = "";
        });
        void load();
      },
      /** Moves both views to the dates around an instant (an opened event). */
      focus(instant: string) {
        const date = dateOf(instant, timezone.peek());
        batch(() => {
          month.value = date.slice(0, 7);
          week.value = weekStartOf(date);
        });
      },
      setTimezone(value: string) {
        timezone.value = value;
        notice.value = "";
        void load();
      },
      search(value: string) {
        query.value = value;
        notice.value = "";
        void load();
      },
      more() {
        const isCurrent = captureAuthority();
        return mutate(async () => {
          const version = generation,
            key = JSON.stringify(filters()),
            cursor = nextCursor.peek();
          if (!cursor) return;
          const page = await api.call(c.listEvents, { query: { ...filters(), cursor }, isCurrent });
          if (!isCurrent() || version !== generation || key !== JSON.stringify(filters())) return;
          const seen = new Set(loadedEvents.peek().map((e) => e.id));
          loadedEvents.value = [
            ...loadedEvents.peek(),
            ...page.events.filter((e) => !seen.has(e.id)),
          ];
          nextCursor.value = page.nextCursor;
        });
      },
      save(
        body: z.input<typeof c.eventInput>,
        existing?: c.CalendarEvent,
        creationId?: string,
        /** For one occurrence of a repeating event: how far the change reaches. */
        scope?: EventScope,
      ) {
        const version = context;
        const isCurrent = captureAuthority();
        return mutate(async () => {
          if (existing)
            await api.call(c.updateEvent, {
              params: { id: existing.id },
              isCurrent,
              body: {
                ...body,
                revision: existing.revision,
                sourceMailId:
                  body.sourceMailId === undefined ? existing.sourceMailId : body.sourceMailId,
                ...(scope ? { scope } : {}),
              },
            });
          else if (creations) {
            const id = creationId ?? creations.begin(body);
            if (!id)
              throw new ApiError(
                409,
                "event_save_pending",
                creations.error.peek() || "Check the event waiting above first.",
              );
            const pending = creations.records.peek().find((record) => record.id === id);
            if (
              !pending ||
              JSON.stringify(pending.input) !== JSON.stringify(eventCreationInput.parse(body))
            )
              throw new ApiError(
                409,
                "event_save_changed",
                "The waiting event has different details. Check it first.",
              );
            if (!(await creations.send(id)))
              throw new ApiError(
                409,
                "event_save_unknown",
                creations.records.peek().find((record) => record.id === id)?.error ||
                  creations.error.peek() ||
                  "This event may not have saved. Check it before continuing.",
              );
          } else await api.call(c.createEvent, { body, isCurrent });
          if (version !== context || !isCurrent()) return;
          notice.value = existing ? "Event updated." : "Event added to your calendar.";
          await load();
        });
      },
      remove(id: string, scope?: EventScope) {
        const version = context;
        const isCurrent = captureAuthority();
        return mutate(async () => {
          await api.call(c.deleteEvent, { params: { id }, query: { scope }, isCurrent });
          if (version !== context || !isCurrent()) return;
          notice.value = "Event removed. The conversation is kept.";
          await load();
        });
      },
      async read(id: string) {
        const isCurrent = captureAuthority();
        const version = context,
          reading = ++readGeneration;
        try {
          const response = await api.call(c.getEvent, { params: { id }, isCurrent });
          return isCurrent() && version === context && reading === readGeneration
            ? response.event
            : null;
        } catch (caught) {
          if (isCurrent() && version === context && reading === readGeneration)
            error.value = errorMessage(caught);
          return null;
        }
      },
    };
  },
);
export type CalendarModel = InstanceType<typeof CalendarModel>;

export const EventFormModel = createModel(
  (
    calendar: CalendarModel,
    existing: c.CalendarEvent | null,
    source: SuggestedMail | null,
    defaultTimezone: string,
    now = new Date().toISOString(),
    /** Times picked on the calendar grid for a new event. */
    preset: { start: string; end: string } | null = null,
    /** This person's default reminders, offered for a new event (ADR 0239). */
    defaultReminders: readonly number[] = [],
  ) => {
    /** The calendar the event is in; a new event starts in the default calendar. */
    const calendarId = signal(existing?.calendarId ?? "default");
    const suggestion = existing || preset ? undefined : source?.suggestedEvent;
    const zone = existing?.timezone || suggestion?.timezone || defaultTimezone;
    const tomorrow = Temporal.Instant.from(now)
      .toZonedDateTimeISO(zone)
      .add({ days: 1 })
      .with({ hour: 10, minute: 0, second: 0, millisecond: 0 });
    const title = signal(existing?.title || suggestion?.title || source?.subject || ""),
      start = signal(
        eventLocal(
          existing?.start || preset?.start || suggestion?.start || tomorrow.toInstant().toString(),
          zone,
        ),
      ),
      end = signal(
        eventLocal(
          existing?.end ||
            preset?.end ||
            suggestion?.end ||
            tomorrow.add({ minutes: 30 }).toInstant().toString(),
          zone,
        ),
      ),
      timezone = signal(zone),
      location = signal(existing?.location || suggestion?.location || ""),
      attendees = signal(existing?.attendees ?? (suggestion ? "" : (source?.from ?? ""))),
      linked = signal(Boolean(existing ? existing.sourceMailId : source?.id)),
      reminders = signal<number[]>(
        normalizeReminders(existing ? (existing.reminders ?? []) : defaultReminders),
      ),
      allDay = signal(
        existing ? isAllDay(existing) : preset ? isAllDay({ ...preset, timezone: zone }) : false,
      ),
      startDate = signal(start.peek().slice(0, 10)),
      // All-day end dates are inclusive in the form; the saved end is the next midnight.
      endDate = signal(
        allDay.peek() ? addDays(end.peek().slice(0, 10), -1) : end.peek().slice(0, 10),
      ),
      disambiguation = signal<"reject" | "earlier" | "later">("reject"),
      repeat = signal<RepeatChoice>(repeatChoice(existing?.recurrence, zone)),
      error = signal<string | null>(null),
      creationId = signal<string | null>(null);
    const current = calendar.captureFormScope();
    let closed = false,
      assistanceEdit = 0;
    effect(() => {
      void title.value;
      void start.value;
      void end.value;
      void timezone.value;
      void location.value;
      void attendees.value;
      void linked.value;
      void reminders.value;
      void calendarId.value;
      void allDay.value;
      void startDate.value;
      void endDate.value;
      void disambiguation.value;
      void repeat.value;
      assistanceEdit++;
    });
    effect(() => () => {
      closed = true;
    });
    const sourceMailId = existing ? existing.sourceMailId : source?.id || null;
    return {
      title,
      start,
      end,
      timezone,
      location,
      attendees,
      linked,
      reminders,
      calendarId,
      allDay,
      startDate,
      endDate,
      disambiguation,
      repeat,
      /** This event is one occurrence of a repeating event, so a change asks how far it reaches. */
      occurrence: computed(() => Boolean(existing?.recurrence && existing.occurrence)),
      /** An occurrence that was edited on its own cannot start repeating. */
      canRepeat: computed(() => !(existing?.seriesId && !existing.recurrence)),
      error,
      creationId,
      /** Turns all-day on or off, keeping the chosen dates. */
      setAllDay(value: boolean) {
        if (value === allDay.peek()) return;
        batch(() => {
          if (value) {
            startDate.value = start.peek().slice(0, 10);
            const last = end.peek().endsWith("T00:00")
              ? addDays(end.peek().slice(0, 10), -1)
              : end.peek().slice(0, 10);
            endDate.value = last < startDate.value ? startDate.value : last;
          } else {
            start.value = `${startDate.peek()}T09:00`;
            end.value = `${endDate.peek()}T10:00`;
          }
          allDay.value = value;
          error.value = null;
        });
      },
      isCurrent: () => !closed && current(),
      edited() {
        assistanceEdit++;
      },
      captureAssistanceEdit() {
        const version = assistanceEdit;
        return () =>
          !closed &&
          current() &&
          version === assistanceEdit &&
          !calendar.busy.peek() &&
          creationId.peek() === null;
      },
      applyAssistanceTimezone(value: string) {
        if (closed || !current() || calendar.busy.peek() || creationId.peek()) return false;
        try {
          const prior = timezone.peek(),
            choice = disambiguation.peek(),
            nextStart = eventLocal(eventInstant(start.peek(), prior, choice), value),
            nextEnd = eventLocal(eventInstant(end.peek(), prior, choice), value);
          batch(() => {
            start.value = nextStart;
            end.value = nextEnd;
            timezone.value = value;
            error.value = null;
          });
          return true;
        } catch {
          error.value = "Check the times before using this time zone.";
          return false;
        }
      },
      locked: computed(() => calendar.busy.value || creationId.value !== null),
      saved: computed(
        () =>
          !!creationId.value &&
          calendar.creations.value?.records.value.some(
            (record) => record.id === creationId.value && record.state === "created",
          ),
      ),
      sourceMailId: computed(() => sourceMailId),
      async submit(scope?: EventScope) {
        if (closed || !current() || creationId.peek()) return false;
        error.value = null;
        let body: z.infer<typeof c.eventInput>;
        let recurrence: string | null;
        try {
          recurrence = repeatRule(repeat.peek(), timezone.peek());
        } catch (caught) {
          error.value = caught instanceof Error ? caught.message : "Check the repeat choices.";
          return false;
        }
        try {
          // Preserve exact original instants when editing unrelated fields, including repeated times.
          const instant = (local: string, original?: string) =>
            original &&
            timezone.peek() === existing?.timezone &&
            local === eventLocal(original, timezone.peek())
              ? original
              : eventInstant(local, timezone.peek(), disambiguation.peek());
          if (allDay.peek() && endDate.peek() < startDate.peek()) {
            error.value = "End date must be on or after the start date.";
            return false;
          }
          const [startLocal, endLocal] = allDay.peek()
            ? [`${startDate.peek()}T00:00`, `${addDays(endDate.peek(), 1)}T00:00`]
            : [start.peek(), end.peek()];
          const input = {
            title: title.peek(),
            start: instant(startLocal, existing?.start),
            end: instant(endLocal, existing?.end),
            timezone: timezone.peek(),
            location: location.peek(),
            attendees: attendees.peek(),
            sourceMailId: linked.peek() ? sourceMailId : null,
            // A new event without reminders keeps the original request shape;
            // an edit always names them, so clearing them is saved.
            ...(existing || reminders.peek().length ? { reminders: reminders.peek() } : {}),
            // A new event in the default calendar keeps the original request
            // shape; an edit names the calendar only when it moved.
            ...((existing ? (existing.calendarId ?? "default") : "default") !== calendarId.peek()
              ? { calendarId: calendarId.peek() }
              : {}),
            // A new event names its rule only when it repeats, so a request
            // without one keeps the exact form it always had.
            ...(existing ? { recurrence } : recurrence ? { recurrence } : {}),
          };
          const parsed = c.eventInput.safeParse(input);
          if (!parsed.success) {
            error.value = parsed.error.issues[0]?.message || "Check the event details.";
            return false;
          }
          body = parsed.data;
        } catch {
          error.value =
            "Check the dates and time zone. If the clocks change at this time, choose the earlier or later one; a skipped time cannot be saved.";
          return false;
        }
        const creations = calendar.creations.peek();
        if (!existing && creations) {
          const id = creations.begin(body);
          if (!id) {
            error.value = creations.error.peek() || "Check the event waiting above first.";
            return false;
          }
          creationId.value = id;
        }
        if (closed || !current()) return false;
        const ok = await calendar.save(
          body,
          existing || undefined,
          creationId.peek() ?? undefined,
          scope,
        );
        return !closed && current() && ok;
      },
    };
  },
);
