import { useModel, useSignalEffect, type ReadonlySignal } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { CalendarDays } from "lucide-preact";
import { MailInvitationModel } from "../../core/models/mail-invitation.ts";
import type { MailAttachment } from "../../core/contracts/attachments.ts";
import type {
  InvitationResponse,
  InvitationView,
} from "../../core/contracts/calendar-invitations.ts";
import { useServices } from "../services.ts";
import { usePressed } from "../lib/pressed.ts";
import { Alert } from "./Alert.tsx";

const isCalendarFile = (file: MailAttachment) =>
  /^(text\/calendar|application\/ics)$/i.test(file.type) || /\.ics$/i.test(file.filename);

function when(view: InvitationView) {
  const start = new Date(view.start),
    end = new Date(view.end);
  if (view.allDay) {
    const day = new Intl.DateTimeFormat(undefined, {
      timeZone: view.timezone,
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
    });
    const last = new Date(end.getTime() - 1);
    return day.format(start) === day.format(last)
      ? `${day.format(start)}, all day`
      : `${day.format(start)} – ${day.format(last)}`;
  }
  const date = new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
    }).format(start),
    time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
  return `${date}, ${time.format(start)} – ${time.format(end)}`;
}

const ANSWERS: [InvitationResponse, string][] = [
  ["accepted", "Accept"],
  ["tentative", "Maybe"],
  ["declined", "Decline"],
];
const STATUS: Record<string, string> = {
  accepted: "You accepted",
  tentative: "You answered maybe",
  declined: "You declined",
  "needs-action": "Not answered yet",
};

/**
 * The invitation a message carries (ADR 0240). Loaded only when the message has
 * a calendar file. Nothing changes until the person chooses an action.
 */
export function MailInvitation({
  mailId,
  files,
  onChanged,
}: {
  mailId: string;
  files: ReadonlySignal<MailAttachment[]>;
  /** After the calendar changed, so linked events refresh. */
  onChanged: () => void;
}) {
  const { api } = useServices();
  const model = useModel(
    () => new MailInvitationModel(api, mailId, Intl.DateTimeFormat().resolvedOptions().timeZone),
  );
  useSignalEffect(() => {
    if (files.value.some(isCalendarFile) && model.status.peek() === "idle") void model.load();
  });
  const pressed = usePressed();
  const act = async (name: string, task: () => Promise<boolean>) => {
    if (await pressed.press(name, task)) onChanged();
  };
  return (
    <Show when={model.view}>
      {(view) => {
        const saved = view.saved,
          mine = saved?.role === "attendee" ? saved.selfStatus : null;
        return (
          <section class="mail-invitation" aria-label="Invitation">
            <div class="mail-invitation-summary">
              <CalendarDays size={18} aria-hidden="true" />
              <div>
                <strong>{view.title}</strong>
                <p>{when(view)}</p>
                {view.location && <p>{view.location}</p>}
                {view.organizer && (
                  <p>
                    Organizer: {view.organizer.name || view.organizer.email}
                    {view.guestCount > 1 ? ` · ${view.guestCount} guests` : ""}
                  </p>
                )}
              </div>
            </div>
            {view.repeats !== "none" && (
              <p class="form-help">
                {view.repeats === "saved"
                  ? "This event repeats."
                  : "This event repeats in a way this calendar cannot keep. Only its first date is saved."}
              </p>
            )}
            {view.occurrenceOnly && (
              <p class="form-help">This message changes one date of a repeating event.</p>
            )}
            {view.method === "request" && !view.occurrenceOnly && (
              <>
                {view.conflicts.length > 0 && (
                  <p class="form-help">
                    At the same time: {view.conflicts.map((item) => item.title).join(", ")}
                  </p>
                )}
                {view.stale ? (
                  <p class="form-help">A newer version of this invitation is in your calendar.</p>
                ) : saved?.role === "organizer" ? (
                  <p class="form-help">This is your own event.</p>
                ) : view.canAnswer ? (
                  <div class="mail-invitation-actions">
                    {ANSWERS.map(([response, label]) => (
                      <button
                        key={response}
                        class={mine === response ? "primary-button" : "quiet-button"}
                        aria-pressed={mine === response}
                        disabled={model.busy.value}
                        aria-busy={pressed.busy(response, model.busy.value) || undefined}
                        onClick={() => void act(response, () => model.respond(response))}
                      >
                        {label}
                      </button>
                    ))}
                    {mine && <span class="form-help">{STATUS[mine]}</span>}
                    {!view.willReply && (
                      <span class="form-help">
                        {view.selfEmail
                          ? "No reply will be sent."
                          : "This address was not invited; no reply will be sent."}
                      </span>
                    )}
                  </div>
                ) : (
                  <p class="form-help mail-invitation-caution">
                    This is not from the organizer of the event in your calendar. It cannot change
                    that event.
                  </p>
                )}
              </>
            )}
            {view.method !== "reply" && view.method !== "other" && view.canApply && (
              <div class="mail-invitation-actions">
                <span>
                  {view.method === "cancel"
                    ? view.occurrenceOnly
                      ? "The organizer cancelled this date."
                      : "The organizer cancelled this event."
                    : "The organizer changed this date."}
                </span>
                <button
                  class="quiet-button"
                  disabled={model.busy.value}
                  aria-busy={pressed.busy("apply", model.busy.value) || undefined}
                  onClick={() => void act("apply", model.apply)}
                >
                  {view.method === "cancel"
                    ? view.occurrenceOnly
                      ? "Remove this date"
                      : "Mark as cancelled"
                    : "Update this date"}
                </button>
              </div>
            )}
            {view.method === "cancel" && !view.canApply && (
              <p class="form-help">
                {saved?.cancelled
                  ? "Marked as cancelled in your calendar."
                  : saved?.eventId && !view.fromOrganizer
                    ? "This cancellation is not from the organizer of the event in your calendar. It cannot change that event."
                    : "This event was cancelled. Nothing in your calendar changes."}
              </p>
            )}
            {view.method === "reply" && view.reply && (
              <div class="mail-invitation-actions">
                <span>
                  {view.reply.name || view.reply.email}:{" "}
                  {view.reply.status === "accepted"
                    ? "accepted"
                    : view.reply.status === "declined"
                      ? "declined"
                      : view.reply.status === "tentative"
                        ? "maybe"
                        : "no answer"}
                </span>
                {view.canApply && (
                  <button
                    class="quiet-button"
                    disabled={model.busy.value}
                    aria-busy={pressed.busy("apply", model.busy.value) || undefined}
                    onClick={() => void act("apply", model.apply)}
                  >
                    Record answer
                  </button>
                )}
              </div>
            )}
            {(!view.senderVerified || !view.senderMatches) && view.method !== "other" && (
              <p class="form-help mail-invitation-caution">
                {!view.senderMatches
                  ? view.method === "reply"
                    ? "This answer was not sent from the guest's own address, so it cannot be recorded."
                    : "The sender is not the organizer named in the invitation."
                  : view.method === "reply"
                    ? "The sender could not be verified, so this answer cannot be recorded."
                    : "The sender could not be verified."}
              </p>
            )}
            <Show when={model.notice}>{(notice) => <p role="status">{notice}</p>}</Show>
            <Show when={model.error}>{(error) => <Alert>{error}</Alert>}</Show>
          </section>
        );
      }}
    </Show>
  );
}
