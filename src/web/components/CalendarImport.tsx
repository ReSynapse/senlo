import { useSignal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { Show } from "@preact/signals/utils";
import { Dialog } from "../pages/mail/Dialog.tsx";
import { useServices } from "../services.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import {
  IMPORT_NOTE_LABELS,
  IMPORT_SKIP_LABELS,
  MAX_IMPORT_CHARACTERS,
} from "../../core/calendar-transfer.ts";
import type { CalendarImportResult } from "../../core/contracts/calendars.ts";

const day = (instant: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(instant));
const events = (count: number) => (count === 1 ? "1 event" : `${count} events`);
const label = (map: Record<string, string>, key: string) => map[key] ?? "left out";

/** Imports an `.ics` file into one calendar after a review of what it holds
 * (ADR 0238). Nothing is stored until the person confirms. */
export function CalendarImport({
  zone,
  close,
  imported,
}: {
  /** The calendar page's time zone, for times the file gives without one. */
  zone: string;
  close: () => void;
  imported: () => void;
}) {
  const { calendars } = useServices();
  useEffect(() => calendars.dismiss(), [calendars]);
  const target = useSignal(calendars.calendars.peek()[0]?.id ?? "default"),
    keepReminders = useSignal(false),
    text = useSignal<string | null>(null),
    fileName = useSignal(""),
    problem = useSignal<string | null>(null),
    review = useSignal<CalendarImportResult | null>(null),
    done = useSignal<CalendarImportResult | null>(null);
  const chosen = () =>
    calendars.calendars.peek().find((item) => item.id === target.peek()) ??
    calendars.calendars.peek()[0]!;
  const reset = () => {
    review.value = null;
    done.value = null;
    problem.value = null;
  };
  const send = async (reviewOnly: boolean) => {
    const ics = text.peek();
    if (!ics) {
      problem.value = "Choose a calendar file first.";
      return null;
    }
    return calendars.importFile(chosen(), {
      ics,
      zone,
      keepReminders: keepReminders.peek(),
      review: reviewOnly,
    });
  };
  return (
    <Dialog title="Import a calendar file" close={close} className="calendar-import-dialog">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          problem.value = null;
          if (review.peek()) {
            const result = await send(false);
            if (result) {
              review.value = null;
              done.value = result;
              imported();
            }
          } else review.value = await send(true);
        }}
      >
        <div class="calendar-import">
          <label>
            Calendar file (.ics)
            <input
              type="file"
              accept=".ics,text/calendar"
              onChange={async (e) => {
                reset();
                const file = e.currentTarget.files?.[0];
                text.value = null;
                fileName.value = file?.name ?? "";
                if (!file) return;
                if (file.size > MAX_IMPORT_CHARACTERS) {
                  problem.value =
                    "This file is larger than 2 MB. Export a shorter period and try again.";
                  return;
                }
                text.value = await file.text();
              }}
            />
          </label>
          <label>
            Add to
            <select
              value={target.value}
              onChange={(e) => {
                reset();
                target.value = e.currentTarget.value;
              }}
            >
              {calendars.calendars.value.map((calendar) => (
                <option key={calendar.id} value={calendar.id}>
                  {calendar.name}
                </option>
              ))}
            </select>
          </label>
          <label class="event-link-choice">
            <input
              type="checkbox"
              checked={keepReminders.value}
              onChange={(e) => {
                reset();
                keepReminders.value = e.currentTarget.checked;
              }}
            />
            Keep reminders from the file
          </label>
          <p class="form-help">
            Events already imported are skipped. Nobody is invited or notified, and attendees are
            kept as text.
          </p>
          <Show when={review}>
            {(result) => (
              <div class="calendar-import-review" role="status">
                <p>
                  <strong>{events(result.events)}</strong>
                  {result.first && result.last
                    ? ` from ${day(result.first)} to ${day(result.last)}`
                    : ""}
                  . {events(result.imported)} will be added
                  {result.duplicates
                    ? `; ${events(result.duplicates)} already in your calendar`
                    : ""}
                  .
                </p>
                {result.skipped.length + result.notes.length > 0 && (
                  <ul>
                    {result.skipped.map((entry) => (
                      <li key={entry.reason}>
                        {entry.count} {label(IMPORT_SKIP_LABELS, entry.reason)}
                      </li>
                    ))}
                    {result.notes.map((entry) => (
                      <li key={entry.note}>
                        {entry.count} {label(IMPORT_NOTE_LABELS, entry.note)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </Show>
          <Show when={done}>
            {(result) => (
              <p role="status">
                {events(result.imported)} added to {chosen().name}
                {result.duplicates ? `; ${events(result.duplicates)} were already there` : ""}.
              </p>
            )}
          </Show>
          <Show when={() => problem.value ?? calendars.error.value}>
            {(error) => <Alert>{error}</Alert>}
          </Show>
        </div>
        <div class="dialog-actions">
          {done.value ? (
            <Button onClick={close}>Done</Button>
          ) : (
            <>
              <Button variant="secondary" onClick={close}>
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={review.value !== null && review.value.imported === 0}
                busy={calendars.busy.value}
              >
                {review.value ? `Import ${events(review.value.imported)}` : "Review file"}
              </Button>
            </>
          )}
        </div>
      </form>
    </Dialog>
  );
}
