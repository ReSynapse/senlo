import type { SuggestedMail } from "../../../core/mail-suggestions.ts";
import { SuggestionEvidence } from "../../components/SuggestionEvidence.tsx";
import { type Signal, useModel, useSignal, useSignalEffect } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { useRef } from "preact/hooks";
import { InvoiceAssistance } from "../../components/InvoiceAssistance.tsx";
import { MailDetails } from "../../components/MailDetails.tsx";
import { EventSaveRecovery } from "../../components/EventSaveRecovery.tsx";
import { InlinePanel } from "../../components/InlinePanel.tsx";
import { Alert } from "../../components/Alert.tsx";
import { Button } from "../../components/Button.tsx";
import { EVENT_SCOPES, RemoveEventConfirm } from "../../components/RemoveEventConfirm.tsx";
import { EventGuests } from "../../components/EventGuests.tsx";
import {
  Bell,
  CalendarDays,
  Clock,
  Globe,
  Link2,
  MapPin,
  Repeat,
  Trash2,
  Users,
  Video,
} from "lucide-preact";
import { usePressed } from "../../lib/pressed.ts";
import {
  EventFormModel,
  eventLocal,
  meetingLink,
  type CalendarModel,
  type EventScope,
} from "../../../core/models/calendar.ts";
import {
  NO_REPEAT,
  type RepeatChoice,
  type RepeatKind,
  repeatDayName,
} from "../../../core/models/event-recurrence.ts";
import { WEEKDAYS, type IcsWeekday } from "../../../core/icalendar/index.ts";
import type { CalendarEvent } from "../../../core/contracts/mail.ts";
import { Dialog } from "./Dialog.tsx";
import { ReminderFields } from "../../components/ReminderFields.tsx";
import { useServices } from "../../services.ts";
import { timezones } from "./format.ts";

export function EventComposer({
  inline = false,
  model,
  existing,
  source,
  preset = null,
  close,
  saved,
}: {
  inline?: boolean;
  model: CalendarModel;
  existing: CalendarEvent | null;
  source: SuggestedMail | null;
  /** Times picked on the calendar grid. */
  preset?: { start: string; end: string } | null;
  close: () => void;
  saved: () => void;
}) {
  const errorRef = useRef<HTMLDivElement>(null),
    pressed = usePressed();
  const { reminders: reminderChoices, calendars } = useServices();
  const form = useModel(
    () =>
      new EventFormModel(
        model,
        existing,
        source,
        model.timezone.peek(),
        undefined,
        preset,
        reminderChoices.settings.peek()?.defaultReminders ?? [],
      ),
  );
  const removing = useSignal(false),
    guests = useSignal(false);
  // For one occurrence of a repeating event: which change is waiting for its reach.
  const scoping = useSignal<"save" | "remove" | null>(null);
  // A save this form confirmed needs no entry in Event saves; only interrupted ones stay listed.
  const acknowledge = () => {
    const id = form.creationId.peek();
    if (id) model.creations.peek()?.dismiss(id);
  };
  useSignalEffect(() => {
    if (form.saved.value && !model.busy.value && form.isCurrent()) {
      void model.load();
      acknowledge();
      saved();
      close();
    }
  });
  const { title, start, end, timezone, location, attendees, linked, disambiguation } = form;
  const { allDay, startDate, endDate } = form;
  async function submit(e: Event, scope?: EventScope) {
    e.preventDefault();
    if (form.occurrence.peek() && !scope) {
      scoping.value = "save";
      return;
    }
    scoping.value = null;
    pressed.mark(scope ? `save:${scope}` : "save");
    if (await form.submit(scope)) {
      acknowledge();
      void reminderChoices.refresh();
      saved();
      close();
    } else requestAnimationFrame(() => errorRef.current?.scrollIntoView({ block: "nearest" }));
  }
  const Surface = inline ? InlinePanel : Dialog;
  return (
    <>
      <Surface
        title={existing ? "Edit event" : "Create event"}
        close={close}
        className="event-dialog"
      >
        <form onSubmit={(e) => void submit(e)}>
          <div class="event-editor-body">
            {!existing && model.creations.value && (
              <EventSaveRecovery model={model.creations.value} />
            )}
            <Show when={() => Boolean(source)}>
              <p class="event-source">From {source?.subject || "(No subject)"}</p>
            </Show>
            <fieldset class="event-fields m-0 min-w-0 border-0 p-0" disabled={form.locked.value}>
              <label class="event-title">
                <span class="sr-only">Event title</span>
                <input
                  required
                  maxLength={200}
                  placeholder="Add a title"
                  value={title.value}
                  onInput={(e) => {
                    form.edited();
                    title.value = e.currentTarget.value;
                  }}
                  autoFocus
                />
              </label>
              <EventRow icon={Clock}>
                <Show
                  when={allDay}
                  fallback={
                    <div class="event-when">
                      <label>
                        <span class="event-when-label">Starts</span>
                        <input
                          type="datetime-local"
                          required
                          value={start.value}
                          onInput={(e) => {
                            form.edited();
                            start.value = e.currentTarget.value;
                          }}
                        />
                      </label>
                      <span class="event-when-to" aria-hidden="true">
                        to
                      </span>
                      <label>
                        <span class="event-when-label">Ends</span>
                        <input
                          type="datetime-local"
                          required
                          value={end.value}
                          onInput={(e) => {
                            form.edited();
                            end.value = e.currentTarget.value;
                          }}
                        />
                      </label>
                    </div>
                  }
                >
                  <div class="event-when">
                    <label>
                      <span class="event-when-label">Starts</span>
                      <input
                        type="date"
                        required
                        value={startDate.value}
                        onInput={(e) => {
                          form.edited();
                          startDate.value = e.currentTarget.value;
                        }}
                      />
                    </label>
                    <span class="event-when-to" aria-hidden="true">
                      to
                    </span>
                    <label>
                      <span class="event-when-label">Ends</span>
                      <input
                        type="date"
                        required
                        value={endDate.value}
                        onInput={(e) => {
                          form.edited();
                          endDate.value = e.currentTarget.value;
                        }}
                      />
                    </label>
                  </div>
                </Show>
                <div class="event-when-options">
                  <label class="event-check">
                    <input
                      type="checkbox"
                      checked={allDay.value}
                      onChange={(e) => {
                        form.edited();
                        form.setAllDay(e.currentTarget.checked);
                      }}
                    />
                    All day
                  </label>
                  {/* Changing the zone keeps the clock times; the start and end are read in it. */}
                  <label class="event-zone">
                    <span class="sr-only">Time zone</span>
                    <Globe size={14} aria-hidden="true" />
                    <select
                      required
                      value={timezone.value}
                      onChange={(e) => {
                        form.edited();
                        timezone.value = e.currentTarget.value;
                      }}
                    >
                      {(timezones.includes(timezone.value)
                        ? timezones
                        : [timezone.value, ...timezones]
                      ).map((zone) => (
                        <option key={zone} value={zone}>
                          {zone}
                        </option>
                      ))}
                    </select>
                  </label>
                  <details class="event-clock-change" hidden={allDay.value}>
                    <summary>When clocks change</summary>
                    <label>
                      A time that happens twice
                      <select
                        value={disambiguation.value}
                        onChange={(e) =>
                          (disambiguation.value = e.currentTarget.value as
                            | "reject"
                            | "earlier"
                            | "later")
                        }
                      >
                        <option value="reject">Ask me</option>
                        <option value="earlier">Use the earlier one</option>
                        <option value="later">Use the later one</option>
                      </select>
                    </label>
                  </details>
                </div>
              </EventRow>
              <Show when={form.canRepeat}>
                <EventRow icon={Repeat}>
                  <RepeatFields
                    repeat={form.repeat}
                    startDay={weekdayOf(allDay.value ? startDate.value : start.value)}
                  />
                </EventRow>
              </Show>
              <EventRow icon={MapPin}>
                <label>
                  <span class="sr-only">Location</span>
                  <input
                    maxLength={500}
                    placeholder="Add a place or link"
                    value={location.value}
                    onInput={(e) => {
                      form.edited();
                      location.value = e.currentTarget.value;
                    }}
                  />
                </label>
                <Show when={() => meetingLink(location.value)}>
                  {() => (
                    <a
                      class="text-button event-join"
                      href={meetingLink(location.value)!}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <Video size={14} aria-hidden="true" />
                      Join meeting
                    </a>
                  )}
                </Show>
              </EventRow>
              <EventRow icon={Users}>
                <div class="event-people">
                  <label>
                    <span class="sr-only">Who’s coming</span>
                    <input
                      maxLength={2000}
                      placeholder="Who’s coming (a note; nobody is invited)"
                      value={attendees.value}
                      onInput={(e) => {
                        form.edited();
                        attendees.value = e.currentTarget.value;
                      }}
                    />
                    {attendees.value && (
                      <span class="event-note-tag" aria-hidden="true">
                        Not invited
                      </span>
                    )}
                  </label>
                  {existing && (
                    <Button
                      variant="secondary"
                      disabled={form.locked.value}
                      onClick={() => (guests.value = true)}
                    >
                      Invite guests
                    </Button>
                  )}
                </div>
                {!existing && (
                  <p class="form-help event-hint">
                    To invite people, save first, then open Guests.
                  </p>
                )}
              </EventRow>
              <Show when={() => calendars.calendars.value.length > 1}>
                <EventRow icon={CalendarDays}>
                  <label>
                    <span class="sr-only">Calendar</span>
                    <select
                      value={form.calendarId.value}
                      onChange={(e) => {
                        form.edited();
                        form.calendarId.value = e.currentTarget.value;
                      }}
                    >
                      {calendars.calendars.value.map((calendar) => (
                        <option key={calendar.id} value={calendar.id}>
                          {calendar.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </EventRow>
              </Show>
              <EventRow icon={Bell}>
                <ReminderFields value={form.reminders} label="Reminders" onEdit={form.edited} />
              </EventRow>
              <Show when={() => Boolean(form.sourceMailId.value)}>
                <EventRow icon={Link2}>
                  <label class="event-check">
                    <input
                      type="checkbox"
                      checked={linked.value}
                      onChange={(e) => {
                        form.edited();
                        linked.value = e.currentTarget.checked;
                      }}
                    />
                    Keep conversation link
                  </label>
                </EventRow>
              </Show>
              <Show when={() => form.error.value || (!form.creationId.value && model.error.value)}>
                {(error) => (
                  <div ref={errorRef}>
                    <Alert>{error}</Alert>
                  </div>
                )}
              </Show>
            </fieldset>
            <div class="event-extras">
              <SuggestionEvidence quotes={source?.suggestionQuotes} />
              <InvoiceAssistance
                mailId={() => form.sourceMailId.value}
                locked={() => form.locked.value}
                captureEditor={() => form.captureAssistanceEdit()}
                applyTitle={(value) => {
                  title.value = value;
                }}
              />
              <MailDetails
                mailId={() => form.sourceMailId.value}
                locked={() => form.locked.value}
                captureEditor={() => form.captureAssistanceEdit()}
                apply={{
                  startsAt: (value) => {
                    start.value = eventLocal(value, timezone.peek());
                  },
                  endsAt: (value) => {
                    end.value = eventLocal(value, timezone.peek());
                  },
                  timezone: form.applyAssistanceTimezone,
                  title: (value) => {
                    title.value = value;
                  },
                  location: (value) => {
                    location.value = value;
                  },
                }}
              />
            </div>
          </div>
          <Show when={scoping}>
            {(change) => (
              <div
                class="dialog-actions event-remove-confirm"
                role="group"
                aria-label="Repeating event"
              >
                <p>
                  {change === "save"
                    ? "This event repeats. Change which events?"
                    : "This event repeats. Remove which events? Conversations are kept."}
                </p>
                <Button variant="secondary" onClick={() => (scoping.value = null)}>
                  Back
                </Button>
                {EVENT_SCOPES.map(([scope, label]) => (
                  <Button
                    key={scope}
                    variant={
                      scope !== "this" ? "secondary" : change === "save" ? "primary" : "destructive"
                    }
                    disabled={model.busy.value}
                    busy={pressed.busy(`${change}:${scope}`, model.busy.value)}
                    onClick={async (e) => {
                      if (change === "save") return submit(e, scope);
                      pressed.mark(`remove:${scope}`);
                      if (existing && (await model.remove(existing.id, scope))) {
                        saved();
                        close();
                      }
                    }}
                  >
                    {label}
                  </Button>
                ))}
              </div>
            )}
          </Show>
          <div class="dialog-actions" hidden={scoping.value !== null}>
            {existing && (
              <button
                type="button"
                class="quiet-button event-remove"
                disabled={form.locked.value}
                onClick={() => {
                  if (form.occurrence.peek()) scoping.value = "remove";
                  else removing.value = true;
                }}
              >
                <Trash2 size={16} aria-hidden="true" />
                <span class="event-remove-label">Remove</span>
              </button>
            )}
            <Button variant="secondary" onClick={close}>
              {form.creationId.value ? "Close" : "Cancel"}
            </Button>
            <Button
              type="submit"
              disabled={form.locked.value}
              busy={pressed.busy("save", model.busy.value)}
            >
              {existing ? "Save changes" : "Create event"}
            </Button>
          </div>
        </form>
      </Surface>
      {/* Beside the editor, not inside it: the guests dialog holds its own form and look. */}
      {existing && removing.value && !scoping.value && (
        <RemoveEventConfirm
          event={existing}
          busy={model.busy.value}
          error={model.error.value}
          confirm={async () => {
            if (await model.remove(existing.id)) {
              saved();
              close();
            }
          }}
          cancel={() => (removing.value = false)}
          tellGuests={() => {
            removing.value = false;
            guests.value = true;
          }}
        />
      )}
      {existing && guests.value && (
        <EventGuests
          event={existing}
          close={() => (guests.value = false)}
          onChanged={() => void model.load()}
        />
      )}
    </>
  );
}

/** One editor line: a quiet icon in the gutter, then the field (its label stays for assistive tech). */
function EventRow({
  icon: Icon,
  children,
}: {
  icon: typeof Users;
  children: preact.ComponentChildren;
}) {
  return (
    <div class="event-row">
      <Icon class="event-row-icon" size={18} aria-hidden="true" />
      <div class="event-row-body">{children}</div>
    </div>
  );
}

const REPEAT_UNITS = {
  daily: ["day", "days"],
  weekly: ["week", "weeks"],
  monthly: ["month", "months"],
  yearly: ["year", "years"],
} as const;

/** The ICS weekday of a `YYYY-MM-DD…` field value, or null while it is incomplete. */
function weekdayOf(value: string): IcsWeekday | null {
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`).getUTCDay();
  return Number.isNaN(day) ? null : WEEKDAYS[(day + 6) % 7]!;
}

function RepeatFields({
  repeat,
  startDay,
}: {
  repeat: Signal<RepeatChoice>;
  /** A weekly repeat with no days picked repeats on the start's weekday; its chip shows that. */
  startDay: IcsWeekday | null;
}) {
  // A rule the editor cannot express stays selectable as it was saved.
  const custom = useRef(repeat.peek().kind === "other" ? repeat.peek().rule : null);
  const set = (change: Partial<RepeatChoice>) => (repeat.value = { ...repeat.peek(), ...change });
  const choice = repeat.value;
  const unit = choice.kind === "none" || choice.kind === "other" ? null : REPEAT_UNITS[choice.kind];
  const repeating = unit !== null;
  return (
    <div class="event-repeat">
      <div class="event-inline">
        <label>
          <span class="sr-only">Repeat</span>
          <select
            value={choice.kind}
            onChange={(e) => {
              const kind = e.currentTarget.value as RepeatKind;
              set(kind === "other" ? { ...NO_REPEAT, kind, rule: custom.current } : { kind });
            }}
          >
            <option value="none">Does not repeat</option>
            <option value="daily">Daily</option>
            <option value="weekly">Weekly</option>
            <option value="monthly">Monthly</option>
            <option value="yearly">Yearly</option>
            {custom.current && <option value="other">Custom rule</option>}
          </select>
        </label>
        {repeating && (
          <label class="event-inline-label">
            <span class="sr-only">Every</span>
            <span aria-hidden="true">every</span>
            <input
              class="event-number"
              type="number"
              min={1}
              max={999}
              value={choice.every}
              onInput={(e) => set({ every: Number(e.currentTarget.value) })}
            />
            {unit[choice.every === 1 ? 0 : 1]}
          </label>
        )}
      </div>
      {repeating && choice.kind === "weekly" && (
        <fieldset class="event-repeat-days">
          <legend class="sr-only">On</legend>
          {WEEKDAYS.map((day) => (
            <label
              key={day}
              class={`event-day${!choice.days.length && day === startDay ? " is-implied" : ""}`}
            >
              <input
                type="checkbox"
                checked={choice.days.includes(day)}
                onChange={(e) =>
                  set({
                    days: e.currentTarget.checked
                      ? [...choice.days, day]
                      : choice.days.filter((item) => item !== day),
                  })
                }
              />
              {repeatDayName(day)}
            </label>
          ))}
        </fieldset>
      )}
      {repeating && (
        <div class="event-inline">
          <label class="event-inline-label">
            Ends
            <select
              value={choice.ends}
              onChange={(e) => set({ ends: e.currentTarget.value as RepeatChoice["ends"] })}
            >
              <option value="never">Never</option>
              <option value="on">On a date</option>
              <option value="after">After a number of times</option>
            </select>
          </label>
          {choice.ends === "on" && (
            <label>
              <span class="sr-only">Last day</span>
              <input
                type="date"
                required
                value={choice.until}
                onInput={(e) => set({ until: e.currentTarget.value })}
              />
            </label>
          )}
          {choice.ends === "after" && (
            <label class="event-inline-label">
              <span class="sr-only">Times</span>
              <input
                class="event-number"
                type="number"
                min={1}
                max={730}
                value={choice.count}
                onInput={(e) => set({ count: Number(e.currentTarget.value) })}
              />
              <span aria-hidden="true">times</span>
            </label>
          )}
        </div>
      )}
    </div>
  );
}
