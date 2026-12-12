import type { Signal } from "@preact/signals";
import { Plus, X } from "lucide-preact";
import {
  MAX_EVENT_REMINDERS,
  REMINDER_OFFSETS,
  normalizeReminders,
  reminderLabel,
} from "../../core/calendar-reminders.ts";

/** One select per reminder, with Add and Remove; the list stays sorted and unique. */
export function ReminderFields({
  value,
  label,
  onEdit,
}: {
  value: Signal<number[]>;
  /** Names the group, for example "Reminders". */
  label: string;
  onEdit?: () => void;
}) {
  const chosen = value.value;
  const free = REMINDER_OFFSETS.filter((offset) => !chosen.includes(offset));
  const set = (next: number[]) => {
    onEdit?.();
    value.value = normalizeReminders(next);
  };
  return (
    <fieldset class="reminder-fields">
      <legend>{label}</legend>
      {chosen.length === 0 && <p class="form-help m-0">No reminder.</p>}
      {chosen.map((offset, index) => (
        <div class="reminder-row" key={offset}>
          <select
            aria-label={`Reminder ${index + 1}`}
            value={String(offset)}
            onChange={(e) =>
              set(chosen.map((item) => (item === offset ? Number(e.currentTarget.value) : item)))
            }
          >
            {REMINDER_OFFSETS.filter((item) => item === offset || !chosen.includes(item)).map(
              (item) => (
                <option key={item} value={String(item)}>
                  {reminderLabel(item)}
                </option>
              ),
            )}
          </select>
          <button
            type="button"
            class="icon-button has-tip"
            aria-label={`Remove reminder ${index + 1}`}
            data-tip="Remove"
            onClick={() => set(chosen.filter((item) => item !== offset))}
          >
            <X size={16} />
          </button>
        </div>
      ))}
      {chosen.length < MAX_EVENT_REMINDERS && free.length > 0 && (
        <button
          type="button"
          class="quiet-button reminder-add"
          onClick={() => set([...chosen, free.includes(10) ? 10 : free[0]!])}
        >
          <Plus size={16} />
          Add reminder
        </button>
      )}
    </fieldset>
  );
}
