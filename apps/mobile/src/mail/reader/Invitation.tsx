import { useModel, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { CalendarDays } from "lucide-react-native";
import type { MailAttachment } from "../../../../../src/core/contracts/attachments.ts";
import type {
  InvitationResponse,
  InvitationView,
} from "../../../../../src/core/contracts/calendar-invitations.ts";
import type { AttachmentsModel } from "../../../../../src/core/models/attachments.ts";
import { MailInvitationModel } from "../../../../../src/core/models/mail-invitation.ts";
import { api } from "../../services";
import { Pill } from "../../calm";
import { ErrorMessage } from "../../components";
import { usePressed } from "../../pressed";
import { useTheme } from "../../styles";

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
const REPLY: Record<string, string> = {
  accepted: "accepted",
  declined: "declined",
  tentative: "maybe",
};

/**
 * The invitation a message carries, as web's MailInvitation (ADR 0240). Loaded
 * only when the message has a calendar file; nothing changes until the person
 * chooses an action. Key it by message.
 */
export function MailInvitation({
  mailId,
  files,
  onChanged,
}: {
  mailId: string;
  files: AttachmentsModel;
  /** After the calendar changed, so linked events refresh. */
  onChanged: () => void;
}) {
  useSignals();
  const { categoryColors, colors, ui } = useTheme();
  const model = useModel(
    () => new MailInvitationModel(api, mailId, Intl.DateTimeFormat().resolvedOptions().timeZone),
  );
  // One busy flag covers every answer; only the pressed one spins.
  const pressed = usePressed();
  useSignalEffect(() => {
    if (files.files.value.some(isCalendarFile) && model.status.peek() === "idle") void model.load();
  });
  const view = model.view.value;
  if (!view) return null;
  const act = async (task: () => Promise<boolean>) => {
    if (await task()) onChanged();
  };
  const busy = model.busy.value,
    saved = view.saved,
    mine = saved?.role === "attendee" ? saved.selfStatus : null,
    caution = [ui.muted, { color: categoryColors.amber }];
  return (
    <View accessibilityLabel="Invitation" style={ui.card}>
      <View style={[ui.row, { alignItems: "flex-start" }]}>
        <CalendarDays size={18} color={colors.ink} strokeWidth={1.8} />
        <View style={[ui.grow, { gap: 2 }]}>
          <Text style={[ui.body, { fontWeight: "600" }]}>{view.title}</Text>
          <Text style={ui.muted}>{when(view)}</Text>
          {view.location ? <Text style={ui.muted}>{view.location}</Text> : null}
          {view.organizer ? (
            <Text style={ui.muted}>
              Organizer: {view.organizer.name || view.organizer.email}
              {view.guestCount > 1 ? ` · ${view.guestCount} guests` : ""}
            </Text>
          ) : null}
        </View>
      </View>
      {view.repeats !== "none" ? (
        <Text style={ui.muted}>
          {view.repeats === "saved"
            ? "This event repeats."
            : "This event repeats in a way this calendar cannot keep. Only its first date is saved."}
        </Text>
      ) : null}
      {view.occurrenceOnly ? (
        <Text style={ui.muted}>This message changes one date of a repeating event.</Text>
      ) : null}
      {view.method === "request" && !view.occurrenceOnly ? (
        <>
          {view.conflicts.length > 0 ? (
            <Text style={ui.muted}>
              At the same time: {view.conflicts.map((item) => item.title).join(", ")}
            </Text>
          ) : null}
          {view.stale ? (
            <Text style={ui.muted}>A newer version of this invitation is in your calendar.</Text>
          ) : saved?.role === "organizer" ? (
            <Text style={ui.muted}>This is your own event.</Text>
          ) : view.canAnswer ? (
            <View style={{ gap: 6 }}>
              <View style={ui.wrap}>
                {ANSWERS.map(([response, label]) => (
                  <Pill
                    key={response}
                    label={label}
                    tone={mine === response ? "accent" : "quiet"}
                    selected={mine === response}
                    disabled={busy}
                    busy={busy && pressed.busy(response, true)}
                    onPress={() =>
                      void pressed.press(response, () => act(() => model.respond(response)))
                    }
                  />
                ))}
              </View>
              {!view.willReply ? (
                <Text style={ui.muted}>
                  {view.selfEmail
                    ? "No reply will be sent."
                    : "This address was not invited; no reply will be sent."}
                </Text>
              ) : null}
            </View>
          ) : (
            <Text style={caution}>
              This is not from the organizer of the event in your calendar. It cannot change that
              event.
            </Text>
          )}
        </>
      ) : null}
      {view.method !== "reply" && view.method !== "other" && view.canApply ? (
        <View style={{ gap: 6 }}>
          <Text style={ui.body}>
            {view.method === "cancel"
              ? view.occurrenceOnly
                ? "The organizer cancelled this date."
                : "The organizer cancelled this event."
              : "The organizer changed this date."}
          </Text>
          <Pill
            label={
              view.method === "cancel"
                ? view.occurrenceOnly
                  ? "Remove this date"
                  : "Mark as cancelled"
                : "Update this date"
            }
            disabled={busy}
            busy={busy && pressed.busy("apply", true)}
            onPress={() => void pressed.press("apply", () => act(model.apply))}
          />
        </View>
      ) : null}
      {view.method === "cancel" && !view.canApply ? (
        <Text style={ui.muted}>
          {saved?.cancelled
            ? "Marked as cancelled in your calendar."
            : saved?.eventId && !view.fromOrganizer
              ? "This cancellation is not from the organizer of the event in your calendar. It cannot change that event."
              : "This event was cancelled. Nothing in your calendar changes."}
        </Text>
      ) : null}
      {view.method === "reply" && view.reply ? (
        <View style={{ gap: 6 }}>
          <Text style={ui.body}>
            {view.reply.name || view.reply.email}: {REPLY[view.reply.status] ?? "no answer"}
          </Text>
          {view.canApply ? (
            <Pill
              label="Record answer"
              disabled={busy}
              busy={busy && pressed.busy("record", true)}
              onPress={() => void pressed.press("record", () => act(model.apply))}
            />
          ) : null}
        </View>
      ) : null}
      {(!view.senderVerified || !view.senderMatches) && view.method !== "other" ? (
        <Text style={caution}>
          {!view.senderMatches
            ? view.method === "reply"
              ? "This answer was not sent from the guest's own address, so it cannot be recorded."
              : "The sender is not the organizer named in the invitation."
            : view.method === "reply"
              ? "The sender could not be verified, so this answer cannot be recorded."
              : "The sender could not be verified."}
        </Text>
      ) : null}
      {model.notice.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {model.notice.value}
        </Text>
      ) : null}
      <ErrorMessage message={model.error.value} />
    </View>
  );
}
