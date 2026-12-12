import { useModel, useSignal } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { useEffect } from "preact/hooks";
import { X } from "lucide-preact";
import { EventGuestsModel } from "../../core/models/event-guests.ts";
import type { CalendarEvent } from "../../core/contracts/mail.ts";
import { Dialog } from "../pages/mail/Dialog.tsx";
import { useServices } from "../services.ts";
import { usePressed } from "../lib/pressed.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { Loading } from "./Loading.tsx";

const ANSWER: Record<string, string> = {
  accepted: "Accepted",
  declined: "Declined",
  tentative: "Maybe",
  "needs-action": "No answer yet",
};

/** An event's guests and its invitations (ADR 0241). */
export function EventGuests({
  event: opened,
  close,
  onChanged,
}: {
  event: CalendarEvent;
  close: () => void;
  onChanged: () => void;
}) {
  const { api } = useServices();
  const model = useModel(() => new EventGuestsModel(api, opened.id));
  const address = useSignal(""),
    pressed = usePressed();
  useEffect(() => {
    void model.load();
  }, [model]);
  const done = () => {
    onChanged();
    close();
  };
  return (
    <Dialog title={`Guests: ${opened.title}`} close={done} className="guests-dialog">
      <Show
        when={model.event}
        fallback={
          <div class="guests-body">
            <Loading label="Loading guests…" />
          </div>
        }
      >
        {(event) => {
          const meeting = event.meeting ?? null,
            guests = event.guests ?? [],
            invited = meeting?.role === "attendee",
            sent = meeting?.role === "organizer" && meeting.sentSequence !== null;
          return (
            <div class="guests-body">
              {meeting && invited && (
                <p class="form-help">
                  Organized by {meeting.organizer.name || meeting.organizer.email}. You:{" "}
                  {ANSWER[meeting.selfStatus]?.toLowerCase()}.
                  {meeting.cancelled ? " The organizer cancelled this event." : ""}
                </p>
              )}
              {guests.length === 0 && <p class="form-help">No guests yet.</p>}
              <ul class="guest-list">
                {guests.map((guest) => (
                  <li key={guest.email}>
                    <span>
                      {guest.name ? `${guest.name} (${guest.email})` : guest.email}
                      <small>{ANSWER[guest.status]}</small>
                    </span>
                    {!invited && (
                      <button
                        type="button"
                        class="icon-button has-tip"
                        aria-label={`Remove ${guest.email}`}
                        data-tip="Remove"
                        disabled={model.busy.value}
                        aria-busy={
                          pressed.busy(`remove:${guest.email}`, model.busy.value) || undefined
                        }
                        onClick={() =>
                          void pressed.press(`remove:${guest.email}`, () =>
                            model.remove(guest.email),
                          )
                        }
                      >
                        <X size={16} />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              {!invited && (
                <>
                  <form
                    class="guest-add"
                    onSubmit={async (e) => {
                      e.preventDefault();
                      pressed.mark("add");
                      if (await model.add(address.peek())) address.value = "";
                    }}
                  >
                    <label>
                      Add a guest
                      <input
                        type="email"
                        value={address.value}
                        onInput={(e) => (address.value = e.currentTarget.value)}
                        placeholder="name@example.com"
                      />
                    </label>
                    <Button
                      type="submit"
                      variant="ghost"
                      disabled={model.busy.value}
                      busy={pressed.busy("add", model.busy.value)}
                    >
                      Add
                    </Button>
                  </form>
                  <Show when={() => model.mailboxes.value.length > 1}>
                    <label>
                      Send from
                      <select
                        value={model.mailboxId.value}
                        onChange={(e) => (model.mailboxId.value = e.currentTarget.value)}
                      >
                        {model.mailboxes.value.map((box) => (
                          <option key={box.id} value={box.id}>
                            {box.address}
                          </option>
                        ))}
                      </select>
                    </label>
                  </Show>
                  <p class="form-help">
                    Guests get an email with the event from your address. Changing the list sends
                    nothing until you choose to.
                  </p>
                </>
              )}
              <Show when={model.removedGuest}>
                {(guest) => (
                  <p class="guest-removed">
                    <span>{guest} was invited before.</span>
                    <Button
                      variant="ghost"
                      disabled={model.busy.value}
                      busy={pressed.busy("cancelRemoved", model.busy.value)}
                      onClick={() =>
                        void pressed.press("cancelRemoved", () => model.cancelRemoved())
                      }
                    >
                      Send them a cancellation
                    </Button>
                  </p>
                )}
              </Show>
              <Show when={model.notice}>{(notice) => <p role="status">{notice}</p>}</Show>
              <Show when={model.error}>{(error) => <Alert>{error}</Alert>}</Show>
              <div class="dialog-actions">
                <Button variant="secondary" onClick={done}>
                  Close
                </Button>
                {!invited && sent && (
                  <Button
                    variant="secondary"
                    disabled={model.busy.value || guests.length === 0}
                    busy={pressed.busy("cancel", model.busy.value)}
                    onClick={() => void pressed.press("cancel", () => model.send("cancel"))}
                  >
                    Send cancellation
                  </Button>
                )}
                {!invited && (
                  <Button
                    disabled={model.busy.value || guests.length === 0 || !model.mailboxId.value}
                    busy={pressed.busy("request", model.busy.value)}
                    onClick={() => void pressed.press("request", () => model.send("request"))}
                  >
                    {sent ? "Send update" : "Send invitations"}
                  </Button>
                )}
              </div>
            </div>
          );
        }}
      </Show>
    </Dialog>
  );
}
