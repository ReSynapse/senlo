import type { CalendarEvent } from "../../core/contracts/mail.ts";
import { ConfirmationDialog } from "./ConfirmationDialog.tsx";

/** Which events of a repeating series a change reaches: widest first, so the most common
 * choice, this event, sits last where the committing action goes. */
export const EVENT_SCOPES = [
  ["all", "All events"],
  ["following", "This and following"],
  ["this", "This event"],
] as const;

/** The one confirmation for removing a single event, from the agenda or the editor. */
export function RemoveEventConfirm({
  event,
  busy,
  error,
  confirm,
  cancel,
  tellGuests,
}: {
  event: CalendarEvent;
  busy: boolean;
  error: string | null;
  confirm: () => void;
  cancel: () => void;
  /** Opens the guests, where a cancellation can be sent first. */
  tellGuests?: () => void;
}) {
  const invited =
    event.meeting?.role === "organizer" &&
    event.meeting.sentSequence !== null &&
    !event.meeting.cancelled;
  return (
    <ConfirmationDialog
      title={`Remove ${event.title}?`}
      confirmLabel="Remove event"
      cancelLabel="Keep event"
      busy={busy}
      error={error}
      confirm={confirm}
      cancel={cancel}
    >
      <p>Its conversation is kept.</p>
      {invited && tellGuests && (
        <p class="event-removal-guests">
          <span>Guests were invited and are not told.</span>
          <button type="button" class="quiet-button" onClick={tellGuests}>
            Send a cancellation
          </button>
        </p>
      )}
    </ConfirmationDialog>
  );
}
