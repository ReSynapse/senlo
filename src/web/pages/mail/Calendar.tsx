import { useComputed, useSignal, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { useEffect, useRef } from "preact/hooks";
import {
  Bell,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Globe,
  Link as LinkIcon,
  PenLine,
  Plus,
  Search,
  Trash2,
  Users,
  Video,
} from "lucide-preact";
import {
  dayBlocks,
  eventLocal,
  eventsOn,
  isAllDay,
  meetingLink,
  type CalendarModel,
} from "../../../core/models/calendar.ts";
import type { CalendarEvent } from "../../../core/contracts/mail.ts";
import { Dialog } from "./Dialog.tsx";
import { describeRepeat } from "../../../core/models/event-recurrence.ts";
import { eventRange, eventSummary, timeLabelIn, timezones } from "./format.ts";
import { FeedbackToast } from "../../components/FeedbackToast.tsx";
import { Loading } from "../../components/Loading.tsx";
import { Alert } from "../../components/Alert.tsx";
import { Button } from "../../components/Button.tsx";
import { usePressed } from "../../lib/pressed.ts";
import { ReminderSettings } from "../../components/ReminderSettings.tsx";
import { CalendarList } from "../../components/CalendarList.tsx";
import { CalendarImport } from "../../components/CalendarImport.tsx";
import { useServices } from "../../services.ts";
import { EventGuests } from "../../components/EventGuests.tsx";
import { EVENT_SCOPES, RemoveEventConfirm } from "../../components/RemoveEventConfirm.tsx";

export function Calendar({
  model,
  onCreate,
  onEdit,
  onSource,
  onChanged,
}: {
  model: CalendarModel;
  /** Opens the editor, with times when a free slot or day was picked. */
  onCreate: (preset?: { start: string; end: string }) => void;
  onEdit: (event: CalendarEvent) => void;
  onSource: (id: string) => void;
  /** After a removal here, so conversations drop the event too. */
  onChanged: () => void;
}) {
  const removing = useSignal<CalendarEvent | null>(null),
    reminderSettings = useSignal(false),
    calendarList = useSignal(false),
    guestsOf = useSignal<CalendarEvent | null>(null),
    calendarImport = useSignal(false),
    search = useSignal(model.query.peek());
  const { calendars } = useServices();
  const pressed = usePressed();
  // Hidden calendars are this person's choice; their events stay loaded.
  useSignalEffect(() => model.hideCalendars(calendars.hidden.value));
  useEffect(() => {
    void model.load();
  }, [model]);
  const monthLabel = useComputed(() => {
    if (model.view.value === "week") {
      const days = model.weekDays.value;
      return new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      }).formatRange(
        new Date(`${days[0]!.date}T12:00:00Z`),
        new Date(`${days[6]!.date}T12:00:00Z`),
      );
    }
    return new Intl.DateTimeFormat(undefined, {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date(`${model.month.value}-01T12:00:00Z`));
  });
  const unit = useComputed(() => (model.view.value === "week" ? "week" : "month"));
  const today = useComputed(() =>
    eventLocal(new Date().toISOString(), model.timezone.value).slice(0, 10),
  );
  return (
    <section class="full-page calendar-page">
      <div class="page-title">
        <div>
          <h1>Calendar</h1>
        </div>
        <div class="calendar-title-actions">
          {/* Phones keep the icons; the labels stay for assistive tech. */}
          <button class="quiet-button" onClick={() => (calendarList.value = true)}>
            <CalendarDays size={16} />
            <span class="calendar-action-label">Calendars</span>
          </button>
          <button class="quiet-button" onClick={() => (reminderSettings.value = true)}>
            <Bell size={16} />
            <span class="calendar-action-label">Reminders</span>
          </button>
          <button class="primary-button" onClick={() => onCreate()}>
            <Plus size={16} />
            <span class="calendar-action-label">New event</span>
          </button>
        </div>
      </div>
      {reminderSettings.value && (
        <ReminderSettings close={() => (reminderSettings.value = false)} />
      )}
      {calendarList.value && (
        <CalendarList
          close={() => (calendarList.value = false)}
          onImport={() => {
            calendarList.value = false;
            calendarImport.value = true;
          }}
        />
      )}
      {calendarImport.value && (
        <CalendarImport
          zone={model.timezone.value}
          close={() => (calendarImport.value = false)}
          imported={() => void model.load()}
        />
      )}
      {guestsOf.value && (
        <EventGuests
          event={guestsOf.value}
          close={() => (guestsOf.value = null)}
          onChanged={() => void model.load()}
        />
      )}
      {/* Month, navigation, search and time zone share one quiet row. */}
      <div class="calendar-controls">
        <div class="calendar-month">
          <h2>{monthLabel}</h2>
          <button class="quiet-button" onClick={() => model.today()}>
            Today
          </button>
          <button
            class="icon-button has-tip"
            aria-label={`Previous ${unit.value}`}
            data-tip={`Previous ${unit.value}`}
            onClick={() => model.step(-1)}
          >
            <ChevronLeft size={18} />
          </button>
          <button
            class="icon-button has-tip"
            aria-label={`Next ${unit.value}`}
            data-tip={`Next ${unit.value}`}
            onClick={() => model.step(1)}
          >
            <ChevronRight size={18} />
          </button>
        </div>
        <div class="calendar-filters">
          <div class="calendar-views" role="group" aria-label="Calendar view">
            {(["week", "month"] as const).map((view) => (
              <button
                key={view}
                aria-pressed={model.view.value === view}
                onClick={() => model.setView(view)}
              >
                {view === "week" ? "Week" : "Month"}
              </button>
            ))}
          </div>
          {/* Enter searches; the one field submits the form on its own. */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              model.search(search.peek().trim());
            }}
          >
            <label class="calendar-search">
              <Search size={16} aria-hidden="true" />
              <span class="sr-only">Search events</span>
              <input
                type="search"
                value={search.value}
                onInput={(e) => {
                  search.value = e.currentTarget.value;
                  // The field's own clear button ends the search too.
                  if (!search.value && model.query.peek()) model.search("");
                }}
                placeholder="Title, place or person"
              />
            </label>
          </form>
          <label class="calendar-zone">
            <Globe size={16} aria-hidden="true" />
            <span class="sr-only">Calendar time zone</span>
            <select
              value={model.timezone.value}
              onChange={(e) => model.setTimezone(e.currentTarget.value)}
            >
              {timezones.map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      <Show when={model.query}>
        {(query) => (
          <p class="calendar-search-status" role="status">
            Events matching “{query}”
            <button
              class="text-button"
              onClick={() => {
                search.value = "";
                model.search("");
              }}
            >
              Clear search
            </button>
          </p>
        )}
      </Show>
      <Show when={() => !removing.value && model.error.value}>
        {(error) => (
          <Alert>
            {error}{" "}
            <button class="text-button" onClick={() => void model.load()}>
              Try again
            </button>
          </Alert>
        )}
      </Show>
      <FeedbackToast message={model.notice} empty="" />
      <Show when={() => model.status.value === "loading"}>
        <Loading label="Loading calendar…" />
      </Show>
      <Show when={() => model.view.value === "week"}>
        <WeekView model={model} today={today} onCreate={onCreate} onEdit={onEdit} />
      </Show>
      <Show when={() => model.view.value === "month"}>
        <div class="calendar-grid" role="group" aria-label="Month calendar">
          {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
            <div key={d} class="calendar-day-label">
              {d}
            </div>
          ))}
          <For each={model.days}>
            {(day) => (
              <div class={`calendar-cell ${day.outside ? "outside" : ""}`}>
                <button
                  class={`calendar-date ${day.date === today.value ? "today" : ""}`}
                  aria-label={`Show the week of ${dayLabel(day.date)}`}
                  onClick={() => model.openDay(day.date)}
                >
                  <time dateTime={day.date}>{day.day}</time>
                </button>
                <div class="calendar-cell-events">
                  {eventsOn(model.events.value, day).map((e) => (
                    <button
                      key={e.id}
                      class={`calendar-event ${isAllDay(e) ? "all-day" : ""}`}
                      data-calendar-color={calendars.of(e.calendarId).color}
                      onClick={() => onEdit(e)}
                      title={eventSummary(e, model.timezone.value)}
                    >
                      <span class="calendar-event-time">
                        {isAllDay(e)
                          ? ""
                          : eventLocal(e.start, model.timezone.value).slice(0, 10) === day.date
                            ? timeLabelIn(e.start, model.timezone.value)
                            : "Continues"}
                      </span>{" "}
                      <span>{e.title}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </For>
        </div>
      </Show>
      <div class="agenda">
        <h2>{model.view.value === "week" ? "This week" : "This month"}</h2>
        <Show
          when={() => model.agenda.value.length > 0}
          fallback={
            <Show when={() => model.status.value === "ready"}>
              <p class="text-muted">
                {model.nextCursor.value
                  ? "Load more to see the rest."
                  : model.query.value
                    ? `No matching events this ${unit.value}.`
                    : `Nothing planned this ${unit.value}.`}
              </p>
            </Show>
          }
        >
          <For each={model.agenda}>
            {(event) => (
              <div class="agenda-row">
                <div class="agenda-date">
                  <strong>
                    {eventLocal(
                      event.start,
                      isAllDay(event) ? event.timezone : model.timezone.value,
                    ).slice(8, 10)}
                  </strong>
                  <span>
                    {new Intl.DateTimeFormat(undefined, {
                      month: "short",
                      timeZone: isAllDay(event) ? event.timezone : model.timezone.value,
                    }).format(new Date(event.start))}
                  </span>
                </div>
                <div>
                  <strong>{event.title}</strong>
                  <p>
                    {isAllDay(event)
                      ? allDaySummary(event)
                      : eventRange(event, model.timezone.value)}
                    {event.isDemo ? " · Demo" : ""}
                  </p>
                  <Show when={() => calendars.calendars.value.length > 1}>
                    <p class="agenda-calendar">
                      <span
                        class="calendar-dot"
                        data-calendar-color={calendars.of(event.calendarId).color}
                      />
                      {calendars.of(event.calendarId).name}
                    </p>
                  </Show>
                  <Show when={() => Boolean(event.recurrence)}>
                    <p>{describeRepeat(event.recurrence, event.timezone)}</p>
                  </Show>
                  <Show when={() => !isAllDay(event) && event.timezone !== model.timezone.value}>
                    <p>
                      {eventRange(event, event.timezone)} · {event.timezone} (event time)
                    </p>
                  </Show>
                  <Show when={() => Boolean(event.location)}>
                    <p>{event.location}</p>
                  </Show>
                  <Show when={() => meetingLink(event.location)}>
                    {() => (
                      <a
                        class="text-button event-join"
                        href={meetingLink(event.location)!}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <Video size={12} />
                        Join meeting
                      </a>
                    )}
                  </Show>
                  <Show when={() => (event.guests?.length ?? 0) > 0 || Boolean(event.meeting)}>
                    <p>
                      {event.guests?.length ?? 0} {event.guests?.length === 1 ? "guest" : "guests"}
                      {event.meeting?.cancelled ? " · Cancelled by the organizer" : ""}
                    </p>
                  </Show>
                  <Show when={() => Boolean(event.attendees)}>
                    <p>Who’s coming: {event.attendees}</p>
                  </Show>
                  <Show when={() => Boolean(event.sourceMailId)}>
                    <button class="text-button" onClick={() => onSource(event.sourceMailId!)}>
                      <LinkIcon size={12} />
                      View conversation
                    </button>
                  </Show>
                </div>
                <div class="agenda-actions">
                  <button
                    class="icon-button has-tip"
                    aria-label={`Guests of ${event.title}`}
                    data-tip="Guests"
                    disabled={model.busy.value}
                    onClick={() => (guestsOf.value = event)}
                  >
                    <Users size={16} />
                  </button>
                  <button
                    class="icon-button has-tip"
                    aria-label={`Edit event ${event.title}`}
                    data-tip="Edit"
                    disabled={model.busy.value}
                    onClick={() => onEdit(event)}
                  >
                    <PenLine size={16} />
                  </button>
                  <button
                    class="icon-button has-tip"
                    aria-label={`Remove event ${event.title}`}
                    data-tip="Remove"
                    disabled={model.busy.value}
                    onClick={() => (removing.value = event)}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              </div>
            )}
          </For>
        </Show>
        <Show when={model.nextCursor}>
          <Button
            variant="ghost"
            disabled={model.busy.value || model.status.value === "loading"}
            busy={pressed.busy("more", model.busy.value)}
            onClick={() => void pressed.press("more", () => model.more())}
          >
            Load more events
          </Button>
        </Show>
      </div>
      <Show when={removing}>
        {(event) => {
          const remove = (scope?: "all" | "following" | "this") =>
            pressed.press(`remove:${scope ?? "one"}`, async () => {
              if (await model.remove(event.id, scope)) {
                removing.value = null;
                onChanged();
              }
            });
          const tellGuests = () => {
            removing.value = null;
            guestsOf.value = event;
          };
          if (!(event.recurrence && event.occurrence))
            return (
              <RemoveEventConfirm
                event={event}
                busy={model.busy.value}
                error={model.error.value}
                confirm={() => void remove()}
                cancel={() => (removing.value = null)}
                tellGuests={tellGuests}
              />
            );
          // A repeating event asks which events; the editor asks in the same order.
          return (
            <Dialog title={`Remove ${event.title}?`} close={() => (removing.value = null)}>
              <div class="event-removal-copy">
                <p>This event repeats. Remove which events? Conversations are kept.</p>
                <Show when={model.error}>{(error) => <Alert>{error}</Alert>}</Show>
                <div class="dialog-actions">
                  <Button
                    variant="secondary"
                    disabled={model.busy.value}
                    onClick={() => (removing.value = null)}
                  >
                    Keep event
                  </Button>
                  {EVENT_SCOPES.map(([scope, label]) => (
                    <Button
                      key={scope}
                      variant={scope === "this" ? "destructive" : "secondary"}
                      disabled={model.busy.value}
                      busy={pressed.busy(`remove:${scope}`, model.busy.value)}
                      onClick={() => void remove(scope)}
                    >
                      {label}
                    </Button>
                  ))}
                </div>
              </div>
            </Dialog>
          );
        }}
      </Show>
    </section>
  );
}

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

function dayLabel(date: string) {
  return new Intl.DateTimeFormat(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${date}T12:00:00Z`));
}
function hourLabel(hour: number) {
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", timeZone: "UTC" }).format(
    new Date(Date.UTC(2026, 0, 1, hour)),
  );
}
/** All-day dates read in the event's own zone: "Nov 3" or "Nov 3 – 5". */
function allDaySummary(event: CalendarEvent) {
  const format = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  const first = eventLocal(event.start, event.timezone).slice(0, 10);
  const last = new Date(`${eventLocal(event.end, event.timezone).slice(0, 10)}T12:00:00Z`);
  last.setUTCDate(last.getUTCDate() - 1);
  const start = new Date(`${first}T12:00:00Z`);
  return `${
    start.getTime() === last.getTime() ? format.format(start) : format.formatRange(start, last)
  } · All day`;
}

/**
 * The week: an all-day lane above a 24-hour grid. Clicking an empty hour starts
 * an event there; keyboard users use New event. Phones list the week below instead.
 */
function WeekView({
  model,
  today,
  onCreate,
  onEdit,
}: {
  model: CalendarModel;
  today: { value: string };
  onCreate: (preset?: { start: string; end: string }) => void;
  onEdit: (event: CalendarEvent) => void;
}) {
  const body = useRef<HTMLDivElement>(null);
  const { calendars } = useServices();
  const now = useSignal(Date.now());
  useEffect(() => {
    // Open on the working day rather than midnight.
    if (body.current) body.current.scrollTop = body.current.scrollHeight * (7 / 24) - 12;
    const timer = setInterval(() => {
      now.value = Date.now();
    }, 60_000);
    return () => clearInterval(timer);
  }, [now]);
  const zone = () => model.timezone.value;
  const nowMinutes = useComputed(() => {
    const local = eventLocal(new Date(now.value).toISOString(), zone());
    return Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16));
  });
  function startAt(date: string, hour: number) {
    const day = model.weekDays.peek().find((d) => d.date === date)!;
    const start = Date.parse(day.start) + hour * 3_600_000;
    onCreate({
      start: new Date(start).toISOString(),
      end: new Date(start + 3_600_000).toISOString(),
    });
  }
  return (
    <div class="week-view" role="group" aria-label="Week calendar">
      <div class="week-row week-head">
        <span class="week-gutter" />
        <For each={model.weekDays}>
          {(day) => (
            <div class={`week-day ${day.date === today.value ? "today" : ""}`}>
              <span>
                {new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone: "UTC" }).format(
                  new Date(`${day.date}T12:00:00Z`),
                )}
              </span>
              <time dateTime={day.date}>{day.day}</time>
            </div>
          )}
        </For>
      </div>
      <div class="week-row week-all-day">
        <span class="week-gutter">All day</span>
        <For each={model.weekDays}>
          {(day) => (
            <div class="week-all-day-cell">
              {eventsOn(model.events.value, day)
                .filter(isAllDay)
                .map((e) => (
                  <button
                    key={e.id}
                    class="calendar-event all-day"
                    data-calendar-color={calendars.of(e.calendarId).color}
                    onClick={() => onEdit(e)}
                    title={allDaySummary(e)}
                  >
                    {e.title}
                  </button>
                ))}
            </div>
          )}
        </For>
      </div>
      <div class="week-body" ref={body}>
        <div class="week-row">
          <div class="week-gutter week-hours" aria-hidden="true">
            {HOURS.map((hour) => (
              <span key={hour}>{hour ? hourLabel(hour) : ""}</span>
            ))}
          </div>
          <For each={model.weekDays}>
            {(day) => (
              <div class="week-column">
                {HOURS.map((hour) => (
                  <button
                    key={hour}
                    class="week-slot"
                    tabIndex={-1}
                    aria-hidden="true"
                    onClick={() => startAt(day.date, hour)}
                  />
                ))}
                {dayBlocks(model.events.value, day, zone()).map((block) => (
                  <button
                    key={block.event.id}
                    class={`week-event ${block.height < 45 ? "short" : ""}`}
                    data-calendar-color={calendars.of(block.event.calendarId).color}
                    style={{
                      "--top": block.top,
                      "--height": block.height,
                      "--lane": block.lane,
                      "--lanes": block.lanes,
                    }}
                    onClick={() => onEdit(block.event)}
                    title={eventSummary(block.event, zone())}
                  >
                    <strong>
                      {meetingLink(block.event.location) && (
                        <Video size={12} aria-hidden="true" class="week-event-video" />
                      )}
                      {block.event.title}
                    </strong>
                    <span>
                      {timeLabelIn(block.event.start, zone())}
                      {block.event.location ? ` · ${block.event.location}` : ""}
                    </span>
                  </button>
                ))}
                <Show when={() => day.date === today.value}>
                  <span class="week-now" style={{ "--top": nowMinutes.value }} aria-hidden="true" />
                </Show>
              </div>
            )}
          </For>
        </div>
      </div>
    </div>
  );
}
