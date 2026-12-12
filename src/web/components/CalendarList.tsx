import { useSignal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { For, Show } from "@preact/signals/utils";
import { Download, Link as LinkIcon, Pencil, Plus, Trash2 } from "lucide-preact";
import { Dialog } from "../pages/mail/Dialog.tsx";
import { useServices } from "../services.ts";
import { usePressed } from "../lib/pressed.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { ConfirmationDialog } from "./ConfirmationDialog.tsx";
import {
  CALENDAR_COLORS,
  DEFAULT_CALENDAR_COLOR,
  MAX_CALENDARS,
  type Calendar,
  type CalendarColor,
} from "../../core/contracts/calendars.ts";

const COLOR_LABELS: Record<CalendarColor, string> = {
  violet: "Violet",
  blue: "Blue",
  sage: "Green",
  amber: "Amber",
  rose: "Rose",
};

function ColorChoice({
  value,
  onChange,
  label,
}: {
  value: CalendarColor;
  onChange: (color: CalendarColor) => void;
  label: string;
}) {
  return (
    <div class="calendar-colors" role="radiogroup" aria-label={label}>
      {CALENDAR_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          role="radio"
          class="calendar-color"
          data-calendar-color={color}
          aria-checked={value === color}
          aria-label={COLOR_LABELS[color]}
          title={COLOR_LABELS[color]}
          onClick={() => onChange(color)}
        />
      ))}
    </div>
  );
}

/** The owner's calendars: which ones show, their names and colours (ADR 0237). */
export function CalendarList({
  close,
  onImport,
}: {
  close: () => void;
  /** Opens the file import in place of this list. */
  onImport: () => void;
}) {
  const { calendars } = useServices();
  useEffect(() => calendars.dismiss(), [calendars]);
  const pressed = usePressed();
  const editing = useSignal<Calendar | null>(null),
    removing = useSignal<Calendar | null>(null),
    subscribing = useSignal<Calendar | null>(null),
    address = useSignal<string | null>(null),
    copied = useSignal(false),
    name = useSignal(""),
    color = useSignal<CalendarColor>(DEFAULT_CALENDAR_COLOR),
    newName = useSignal(""),
    newColor = useSignal<CalendarColor>("blue");
  const edit = (calendar: Calendar) => {
    editing.value = calendar;
    removing.value = null;
    name.value = calendar.name;
    color.value = calendar.color;
  };
  return (
    <Dialog title="Calendars" close={close} className="calendar-list-dialog">
      <ul class="calendar-list">
        <For each={calendars.calendars}>
          {(calendar) => (
            <li key={calendar.id}>
              {editing.value?.id === calendar.id ? (
                <form
                  class="calendar-edit"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    pressed.mark("save");
                    if (await calendars.update(calendar, name.peek(), color.peek()))
                      editing.value = null;
                  }}
                >
                  <label>
                    <span class="sr-only">Calendar name</span>
                    <input
                      required
                      maxLength={60}
                      value={name.value}
                      onInput={(e) => (name.value = e.currentTarget.value)}
                    />
                  </label>
                  <ColorChoice
                    value={color.value}
                    onChange={(next) => (color.value = next)}
                    label="Calendar colour"
                  />
                  <div class="calendar-edit-actions">
                    <Button variant="secondary" onClick={() => (editing.value = null)}>
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      disabled={calendars.busy.value}
                      busy={pressed.busy("save", calendars.busy.value)}
                    >
                      Save
                    </Button>
                  </div>
                </form>
              ) : subscribing.value?.id === calendar.id ? (
                <div
                  class="calendar-edit"
                  role="group"
                  aria-label={`Subscribe to ${calendar.name}`}
                >
                  {address.value ? (
                    <>
                      <p>
                        Subscribe to this address in Apple Calendar, Google Calendar or Outlook.
                        Copy it now; it is not shown again.
                      </p>
                      <label>
                        <span class="sr-only">Subscription address</span>
                        <input
                          readOnly
                          value={address.value}
                          onFocus={(e) => e.currentTarget.select()}
                        />
                      </label>
                      <div class="calendar-edit-actions">
                        <Button
                          variant="secondary"
                          onClick={() => {
                            subscribing.value = null;
                            address.value = null;
                          }}
                        >
                          Close
                        </Button>
                        <Button
                          onClick={async () => {
                            await navigator.clipboard?.writeText(address.peek() ?? "");
                            copied.value = true;
                          }}
                        >
                          {copied.value ? "Copied" : "Copy address"}
                        </Button>
                      </div>
                    </>
                  ) : (
                    <>
                      <p>
                        {calendars.feeds.value.some((feed) => feed.calendarId === calendar.id)
                          ? "You already have a private address for this calendar. Replacing it stops the old one; apps using it must subscribe again."
                          : "Other calendar apps can show this calendar through a private address. Anyone who has the address can read its titles, times and places, without attendees."}
                      </p>
                      <div class="calendar-edit-actions">
                        <Button variant="secondary" onClick={() => (subscribing.value = null)}>
                          Cancel
                        </Button>
                        {calendars.feeds.value.some((feed) => feed.calendarId === calendar.id) && (
                          <Button
                            variant="ghost"
                            disabled={calendars.busy.value}
                            busy={pressed.busy("removeFeed", calendars.busy.value)}
                            onClick={() =>
                              pressed.press("removeFeed", async () => {
                                if (await calendars.removeFeed(calendar)) subscribing.value = null;
                              })
                            }
                          >
                            Remove address
                          </Button>
                        )}
                        <Button
                          disabled={calendars.busy.value}
                          busy={pressed.busy("feed", calendars.busy.value)}
                          onClick={() =>
                            pressed.press("feed", async () => {
                              copied.value = false;
                              address.value = await calendars.createFeed(calendar);
                            })
                          }
                        >
                          {calendars.feeds.value.some((feed) => feed.calendarId === calendar.id)
                            ? "Replace address"
                            : "Create address"}
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              ) : (
                <div class="calendar-row">
                  <label class="event-link-choice">
                    <input
                      type="checkbox"
                      checked={!calendar.hidden}
                      onChange={(e) => void calendars.setHidden(calendar, !e.currentTarget.checked)}
                    />
                    <span class="calendar-dot" data-calendar-color={calendar.color} />
                    {calendar.name}
                  </label>
                  <span class="calendar-row-actions">
                    <button
                      type="button"
                      class="icon-button has-tip"
                      aria-label={`Export ${calendar.name}`}
                      data-tip="Export as a file"
                      disabled={calendars.busy.value}
                      aria-busy={
                        pressed.busy(`export:${calendar.id}`, calendars.busy.value) || undefined
                      }
                      onClick={() =>
                        pressed.press(`export:${calendar.id}`, async () => {
                          const file = await calendars.exportFile(calendar);
                          if (!file) return;
                          const url = URL.createObjectURL(
                            new Blob([file.ics], { type: "text/calendar;charset=utf-8" }),
                          );
                          const link = document.createElement("a");
                          link.href = url;
                          link.download = file.filename;
                          link.click();
                          URL.revokeObjectURL(url);
                          calendars.notice.value = file.truncated
                            ? `Exported the first events of ${calendar.name}; the rest do not fit in one file.`
                            : `Exported ${calendar.name}.`;
                        })
                      }
                    >
                      <Download size={16} />
                    </button>
                    <button
                      type="button"
                      class="icon-button has-tip"
                      aria-label={`Subscribe to ${calendar.name}`}
                      data-tip="Show in other calendar apps"
                      onClick={() => {
                        subscribing.value = calendar;
                        address.value = null;
                        editing.value = null;
                        removing.value = null;
                      }}
                    >
                      <LinkIcon size={16} />
                    </button>
                    {calendars.canManage.value && (
                      <button
                        type="button"
                        class="icon-button has-tip"
                        aria-label={`Rename ${calendar.name}`}
                        data-tip="Rename or recolour"
                        onClick={() => edit(calendar)}
                      >
                        <Pencil size={16} />
                      </button>
                    )}
                    {calendars.canManage.value && !calendar.isDefault && (
                      <button
                        type="button"
                        class="icon-button has-tip"
                        aria-label={`Remove ${calendar.name}`}
                        data-tip="Remove"
                        onClick={() => {
                          calendars.dismiss();
                          removing.value = calendar;
                          editing.value = null;
                        }}
                      >
                        <Trash2 size={16} />
                      </button>
                    )}
                  </span>
                </div>
              )}
            </li>
          )}
        </For>
      </ul>
      <p class="form-help">Checked calendars show on your calendar.</p>
      {calendars.canManage.value && calendars.calendars.value.length <= MAX_CALENDARS && (
        <form
          class="calendar-add"
          onSubmit={async (e) => {
            e.preventDefault();
            pressed.mark("add");
            if (await calendars.create(newName.peek().trim(), newColor.peek())) newName.value = "";
          }}
        >
          <label>
            New calendar
            <input
              required
              maxLength={60}
              placeholder="For example Personal or Holidays"
              value={newName.value}
              onInput={(e) => (newName.value = e.currentTarget.value)}
            />
          </label>
          <ColorChoice
            value={newColor.value}
            onChange={(next) => (newColor.value = next)}
            label="New calendar colour"
          />
          <Button
            type="submit"
            variant="secondary"
            disabled={calendars.busy.value}
            busy={pressed.busy("add", calendars.busy.value)}
          >
            <Plus size={16} />
            Add calendar
          </Button>
        </form>
      )}
      <Show when={calendars.notice}>{(notice) => <p role="status">{notice}</p>}</Show>
      <Show when={() => !removing.value && calendars.error.value}>
        {(error) => (
          <div class="px-6">
            <Alert>{error}</Alert>
          </div>
        )}
      </Show>
      <div class="dialog-actions">
        <Button variant="secondary" onClick={onImport}>
          Import a file
        </Button>
        <Button onClick={close}>Done</Button>
      </div>
      <Show when={removing}>
        {(calendar) => (
          <ConfirmationDialog
            title={`Remove ${calendar.name}?`}
            confirmLabel="Remove calendar"
            busy={calendars.busy.value}
            error={calendars.error.value}
            confirm={async () => {
              if (await calendars.remove(calendar)) removing.value = null;
            }}
            cancel={() => (removing.value = null)}
          >
            Its events stay and move to {calendars.calendars.value[0]?.name}.
          </ConfirmationDialog>
        )}
      </Show>
    </Dialog>
  );
}
