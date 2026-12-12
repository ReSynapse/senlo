import { useEffect } from "react";
import { useModel, useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { X } from "lucide-react-native";
import type { CalendarEvent } from "../../../../src/core/contracts/mail.ts";
import { EventGuestsModel } from "../../../../src/core/models/event-guests.ts";
import { api } from "../services";
import { Field, Sheet } from "../components";
import { IconButton, LoadingLine, Pill } from "../calm";
import { usePressed } from "../pressed";
import { useTheme } from "../styles";

const ANSWER: Record<string, string> = {
  accepted: "Accepted",
  declined: "Declined",
  tentative: "Maybe",
  "needs-action": "No answer yet",
};

/** An event's guests and its invitations, as web's EventGuests (ADR 0241). */
export function EventGuests({
  event: opened,
  close,
  onChanged,
}: {
  event: CalendarEvent;
  close: () => void;
  onChanged: () => void;
}) {
  useSignals();
  const { colors, ui } = useTheme();
  const model = useModel(() => new EventGuestsModel(api, opened.id));
  const address = useSignal("");
  // The guests model has one busy flag; only the pressed button spins.
  const pressed = usePressed(),
    spins = (name: string) => model.busy.value && pressed.busy(name, true);
  useEffect(() => {
    void model.load();
  }, [model]);
  const done = () => {
    onChanged();
    close();
  };
  const event = model.event.value,
    busy = model.busy.value,
    meeting = event?.meeting ?? null,
    guests = event?.guests ?? [],
    invited = meeting?.role === "attendee",
    sent = meeting?.role === "organizer" && meeting.sentSequence !== null;
  const add = async () => {
    if (await model.add(address.peek())) address.value = "";
  };
  const footer =
    event && !invited ? (
      <View style={ui.wrap}>
        <Pill
          label={sent ? "Send update" : "Send invitations"}
          tone="accent"
          disabled={busy || guests.length === 0 || !model.mailboxId.value}
          busy={spins("request")}
          onPress={() => void pressed.press("request", () => model.send("request"))}
        />
        {sent ? (
          <Pill
            label="Send cancellation"
            disabled={busy || guests.length === 0}
            busy={spins("cancel")}
            onPress={() => void pressed.press("cancel", () => model.send("cancel"))}
          />
        ) : null}
      </View>
    ) : undefined;
  return (
    <Sheet
      title={`Guests: ${opened.title}`}
      close={done}
      closeDisabled={busy}
      error={model.error.value}
      footer={footer}
    >
      {!event ? (
        model.error.value ? null : (
          <LoadingLine label="Loading guests…" />
        )
      ) : (
        <>
          {meeting && invited ? (
            <Text style={ui.muted}>
              Organized by {meeting.organizer.name || meeting.organizer.email}. You:{" "}
              {ANSWER[meeting.selfStatus]?.toLowerCase()}.
              {meeting.cancelled ? " The organizer cancelled this event." : ""}
            </Text>
          ) : null}
          {guests.length === 0 ? <Text style={ui.muted}>No guests yet.</Text> : null}
          {guests.length ? (
            <View accessibilityLabel="Guests">
              {guests.map((guest) => (
                <View
                  key={guest.email}
                  style={[
                    ui.row,
                    { minHeight: 48, borderBottomWidth: 1, borderBottomColor: colors.line },
                  ]}
                >
                  <View style={ui.grow}>
                    <Text style={ui.body} numberOfLines={1}>
                      {guest.name ? `${guest.name} (${guest.email})` : guest.email}
                    </Text>
                    <Text style={ui.muted}>{ANSWER[guest.status]}</Text>
                  </View>
                  {invited ? null : (
                    <IconButton
                      icon={X}
                      size={17}
                      label={`Remove ${guest.email}`}
                      disabled={busy}
                      busy={spins(`remove:${guest.email}`)}
                      onPress={() =>
                        void pressed.press(`remove:${guest.email}`, () => model.remove(guest.email))
                      }
                    />
                  )}
                </View>
              ))}
            </View>
          ) : null}
          {invited ? null : (
            <>
              <View style={[ui.row, { alignItems: "flex-end" }]}>
                <View style={ui.grow}>
                  <Field
                    label="Add a guest"
                    placeholder="name@example.com"
                    value={address.value}
                    onChangeText={(text) => (address.value = text)}
                    onSubmitEditing={() => void add()}
                    keyboardType="email-address"
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoComplete="email"
                    returnKeyType="done"
                  />
                </View>
                <Pill
                  label="Add"
                  disabled={busy}
                  busy={spins("add")}
                  onPress={() => void pressed.press("add", () => add())}
                />
              </View>
              {model.mailboxes.value.length > 1 ? (
                <View accessibilityRole="radiogroup" accessibilityLabel="Send from">
                  <Text style={ui.label}>Send from</Text>
                  <View style={ui.wrap}>
                    {model.mailboxes.value.map((box) => (
                      <Pill
                        key={box.id}
                        label={box.address}
                        selected={model.mailboxId.value === box.id}
                        onPress={() => (model.mailboxId.value = box.id)}
                      />
                    ))}
                  </View>
                </View>
              ) : null}
              <Text style={ui.muted}>
                Guests get an email with the event from your address. Changing the list sends
                nothing until you choose to.
              </Text>
            </>
          )}
          {model.removedGuest.value ? (
            <View style={{ gap: 8 }}>
              <Text style={ui.body}>{model.removedGuest.value} was invited before.</Text>
              <Pill
                label="Send them a cancellation"
                disabled={busy}
                busy={spins("cancel-removed")}
                onPress={() => void pressed.press("cancel-removed", () => model.cancelRemoved())}
              />
            </View>
          ) : null}
          {model.notice.value ? (
            <Text accessibilityLiveRegion="polite" style={ui.muted}>
              {model.notice.value}
            </Text>
          ) : null}
        </>
      )}
    </Sheet>
  );
}
