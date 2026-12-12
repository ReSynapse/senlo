import { For } from "@preact/signals/utils";
import { Bell, X } from "lucide-preact";
import { isAllDayEvent } from "../../core/calendar-reminders.ts";
import type { UpcomingReminder } from "../../core/contracts/calendar-reminders.ts";
import { useServices } from "../services.ts";

/** "Today 10:00" in the viewer's own zone; Intl only, so the inbox stays free of Temporal. */
function when(reminder: UpcomingReminder) {
  const start = new Date(reminder.start);
  if (isAllDayEvent(reminder))
    return `${new Intl.DateTimeFormat(undefined, {
      timeZone: reminder.timezone,
      weekday: "short",
      day: "numeric",
      month: "short",
    }).format(start)}, all day`;
  const day = (date: Date) =>
    new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(
      date,
    );
  const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(
    start,
  );
  if (day(start) === day(new Date())) return `Today ${time}`;
  return `${new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
  }).format(start)} ${time}`;
}

/** Calendar reminders that are due, shown until dismissed (ADR 0239). */
export function ReminderNotices({ openCalendar }: { openCalendar: () => void }) {
  const { reminders } = useServices();
  return (
    <For each={reminders.due}>
      {(reminder) => (
        <div class="mail-notice reminder-notice" role="status">
          <Bell size={16} aria-hidden="true" />
          <span>
            <strong>{reminder.title}</strong> · {when(reminder)}
            {reminder.location ? ` · ${reminder.location}` : ""}
          </span>
          <button class="quiet-button" onClick={openCalendar}>
            Open calendar
          </button>
          <button
            class="icon-button has-tip"
            aria-label={`Dismiss reminder for ${reminder.title}`}
            data-tip="Dismiss"
            onClick={() => reminders.dismiss(reminder)}
          >
            <X size={16} />
          </button>
        </div>
      )}
    </For>
  );
}
