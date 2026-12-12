import { useModel, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { type CalendarEvent, type Mail } from "../../../../src/core/contracts/mail.ts";
import { EventFormModel, type EventScope } from "../../../../src/core/models/calendar.ts";
import type { MobileMailboxModel } from "../../../../src/core/models/mobile-mailbox.ts";
import { Button, Field, Sheet } from "../components";
import { ConfirmDialog, Pill } from "../calm";
import { usePressed } from "../pressed";
import { useTheme } from "../styles";
import { EventSaveRecovery } from "../EventSaveRecovery";
import { Choices, DateTimeFields, ReminderFields, TimezoneChoice, Toggle } from "./controls";
import { RepeatFields } from "./RepeatFields";
import { calendars, reminders } from "./services";

// "This event" is the dialog's own confirm; these are the wider reaches.
const SCOPES = [
  ["following", "This and following"],
  ["all", "All events"],
] as const;

/** Web's event editor: times, all day, time zone, repeat, calendar, reminders and the link. */
export function EventSheet({
  model,
  details,
}: {
  model: MobileMailboxModel;
  details: { existing: CalendarEvent | null; source: Mail | null };
}) {
  useSignals();
  const { categoryColors, ui } = useTheme();
  const { calendar } = model,
    { existing, source } = details;
  const form = useModel(
    () =>
      new EventFormModel(
        calendar,
        existing,
        source,
        calendar.timezone.peek(),
        undefined,
        null,
        reminders.settings.peek()?.defaultReminders ?? [],
      ),
  );
  const removing = useSignal(false),
    clockChanges = useSignal(false),
    // For one occurrence of a repeating event: which change is waiting for its reach.
    scoping = useSignal<"save" | "remove" | null>(null);
  const pressed = usePressed();
  // A save this form confirmed needs no entry in Event saves; only interrupted ones stay listed.
  const acknowledge = () => {
    const id = form.creationId.peek();
    if (id) calendar.creations.peek()?.dismiss(id);
  };
  const finish = async () => {
    model.eventEditor.value = null;
    await model.mail.reloadLinkedEvents();
  };
  useSignalEffect(() => {
    if (form.saved.value && !calendar.busy.value && form.isCurrent()) {
      acknowledge();
      model.closeEvent();
      void calendar.load();
      void model.mail.reloadLinkedEvents();
    }
  });
  async function submit(scope?: EventScope) {
    if (form.occurrence.peek() && !scope) {
      calendar.error.value = null;
      scoping.value = "save";
      return;
    }
    // The scope dialog stays open while it saves, so its error shows there.
    if (await form.submit(scope)) {
      scoping.value = null;
      acknowledge();
      void reminders.refresh();
      await finish();
    }
  }
  async function remove(scope?: EventScope) {
    if (existing && (await calendar.remove(existing.id, scope))) {
      removing.value = false;
      scoping.value = null;
      await finish();
    }
  }
  const locked = form.locked.value,
    busy = calendar.busy.value;
  const choice = scoping.value;
  // Cancel first, the committing action last (DESIGN.md "Dialogs").
  const footer = (
    <View style={[ui.row, { justifyContent: "flex-end", flexWrap: "wrap" }]}>
      {existing ? (
        <View style={ui.grow}>
          <Button
            label="Remove"
            kind="danger"
            disabled={locked}
            onPress={() => {
              calendar.error.value = null;
              if (form.occurrence.peek()) scoping.value = "remove";
              else removing.value = true;
            }}
          />
        </View>
      ) : null}
      <Button label="Cancel" kind="quiet" disabled={busy} onPress={() => model.closeEvent()} />
      <Button
        label={existing ? "Save changes" : "Create event"}
        disabled={locked}
        busy={busy && pressed.busy("save", true)}
        onPress={() => void pressed.press("save", () => submit())}
      />
    </View>
  );
  return (
    <Sheet
      title={existing ? "Edit event" : "Create event"}
      close={() => model.closeEvent()}
      closeDisabled={busy}
      fullHeight
      error={
        choice || removing.value
          ? null
          : form.error.value || (form.creationId.value ? null : calendar.error.value)
      }
      footer={footer}
    >
      {removing.value ? (
        <ConfirmDialog
          title="Remove this event?"
          body="Its conversation is kept."
          confirmLabel="Remove event"
          cancelLabel="Keep event"
          danger
          busy={busy}
          error={calendar.error.value}
          onConfirm={() => void remove()}
          onCancel={() => (removing.value = false)}
        />
      ) : null}
      {choice ? (
        // One occurrence of a repeating event: which events the change reaches.
        <ConfirmDialog
          title={choice === "save" ? "Change which events?" : "Remove which events?"}
          body={
            choice === "save"
              ? "This event repeats."
              : "This event repeats. Conversations are kept."
          }
          confirmLabel="This event"
          cancelLabel="Back"
          danger={choice === "remove"}
          busy={busy && pressed.busy("this", true)}
          error={form.error.value || calendar.error.value}
          onConfirm={() =>
            void pressed.press("this", () => (choice === "save" ? submit("this") : remove("this")))
          }
          onCancel={() => (scoping.value = null)}
        >
          <View style={{ gap: 8 }}>
            {SCOPES.map(([scope, label]) => (
              <Button
                key={scope}
                label={label}
                kind={choice === "remove" ? "danger" : "quiet"}
                wide
                disabled={busy}
                busy={busy && pressed.busy(scope, true)}
                onPress={() =>
                  void pressed.press(scope, () =>
                    scoping.peek() === "save" ? submit(scope) : remove(scope),
                  )
                }
              />
            ))}
          </View>
        </ConfirmDialog>
      ) : null}
      {!existing && calendar.creations.value ? (
        <EventSaveRecovery model={calendar.creations.value} />
      ) : null}
      {source && !existing ? (
        <Text style={ui.muted}>From: {source.subject || "(No subject)"}</Text>
      ) : null}
      <Field
        label="Event title"
        value={form.title.value}
        onChangeText={(text) => (form.title.value = text)}
        maxLength={200}
        editable={!locked}
      />
      <Toggle
        label="All day"
        value={form.allDay.value}
        disabled={locked}
        onChange={(value) => form.setAllDay(value)}
      />
      {form.allDay.value ? (
        <>
          <DateTimeFields
            label="Starts"
            dateOnly
            disabled={locked}
            value={form.startDate.value}
            onChange={(value) => (form.startDate.value = value)}
          />
          <DateTimeFields
            label="Ends"
            dateOnly
            disabled={locked}
            value={form.endDate.value}
            onChange={(value) => (form.endDate.value = value)}
          />
        </>
      ) : (
        <>
          <DateTimeFields
            label="Starts"
            disabled={locked}
            value={form.start.value}
            onChange={(value) => (form.start.value = value)}
          />
          <DateTimeFields
            label="Ends"
            disabled={locked}
            value={form.end.value}
            onChange={(value) => (form.end.value = value)}
          />
        </>
      )}
      <View style={{ gap: 6 }}>
        <Text style={ui.label}>Time zone</Text>
        <TimezoneChoice
          label="Time zone"
          value={form.timezone.value}
          disabled={locked}
          onChange={(zone) => (form.timezone.value = zone)}
        />
        <Text style={ui.muted}>
          Start and end use this time zone. Changing it keeps the clock times.
        </Text>
      </View>
      {form.allDay.value ? null : (
        <View style={{ gap: 8 }}>
          <Pill
            label="When clocks change"
            selected={clockChanges.value}
            onPress={() => (clockChanges.value = !clockChanges.value)}
          />
          {clockChanges.value ? (
            <Choices
              label="Repeated clock time"
              value={form.disambiguation.value}
              disabled={locked}
              options={[
                ["reject", "Ask me"],
                ["earlier", "Use the earlier one"],
                ["later", "Use the later one"],
              ]}
              onChange={(value) => (form.disambiguation.value = value)}
            />
          ) : null}
        </View>
      )}
      {form.canRepeat.value ? <RepeatFields repeat={form.repeat} disabled={locked} /> : null}
      <Field
        label="Location"
        value={form.location.value}
        onChangeText={(text) => (form.location.value = text)}
        maxLength={500}
        editable={!locked}
      />
      <Field
        label="Who's coming"
        value={form.attendees.value}
        onChangeText={(text) => (form.attendees.value = text)}
        maxLength={2000}
        editable={!locked}
      />
      {calendars.calendars.value.length > 1 ? (
        <View accessibilityRole="radiogroup" accessibilityLabel="Calendar">
          <Text style={ui.label}>Calendar</Text>
          <View style={ui.wrap}>
            {calendars.calendars.value.map((item) => (
              <Pill
                key={item.id}
                label={item.name}
                dotColor={categoryColors[item.color]}
                selected={form.calendarId.value === item.id}
                disabled={locked}
                onPress={() => (form.calendarId.value = item.id)}
              />
            ))}
          </View>
        </View>
      ) : null}
      <ReminderFields
        label="Reminders"
        value={form.reminders.value}
        disabled={locked}
        onChange={(next) => (form.reminders.value = next)}
      />
      {form.sourceMailId.value ? (
        <View style={{ gap: 4 }}>
          {existing && source ? (
            <Text style={ui.muted}>Conversation: {source.subject || "(No subject)"}</Text>
          ) : null}
          <Toggle
            label="Keep conversation link"
            value={form.linked.value}
            disabled={locked}
            onChange={(value) => (form.linked.value = value)}
          />
        </View>
      ) : null}
      <Text style={ui.muted}>To invite people, use Guests on the saved event.</Text>
    </Sheet>
  );
}
