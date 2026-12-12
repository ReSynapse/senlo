import { useSignals } from "@preact/signals-react/runtime";
import { useSignal, useSignalEffect } from "@preact/signals-react";
import { ScrollView, Text, View } from "react-native";
import { eventLocal } from "../../../src/core/models/calendar.ts";
import type { EventCreationModel } from "../../../src/core/models/event-creation.ts";
import { Button, ErrorMessage } from "./components";
import { usePressed } from "./pressed";
import { useTheme } from "./styles";

/**
 * Interrupted event saves, checked by reads before anything is retried. In the shell
 * (`compact`) it is its own card with a scrolling list; inside the event editor it
 * sits on the sheet's paper, so there is no box or scroll area inside the sheet.
 */
export function EventSaveRecovery({
  model,
  compact = false,
}: {
  model: EventCreationModel;
  compact?: boolean;
}) {
  useSignals();
  const { ui } = useTheme();
  const expanded = useSignal(false);
  // One busy flag covers every record; only the pressed button spins.
  const pressed = usePressed(),
    spins = (name: string) => model.busy.value && pressed.busy(name, true);
  useSignalEffect(() => {
    const rows = model.records.value,
      error = model.error.value;
    if (error || rows.some((row) => row.state !== "created" && row.state !== "cancelled"))
      expanded.value = true;
  });
  if (!model.records.value.length && !model.error.value) return null;
  const List = compact ? ScrollView : View;
  return (
    <View accessibilityLabel="Event save recovery" style={compact ? ui.card : { gap: 10 }}>
      {compact ? (
        <Button
          label={`Events to check (${model.records.value.length})`}
          kind="quiet"
          onPress={() => (expanded.value = !expanded.value)}
        />
      ) : (
        <Text accessibilityRole="header" style={ui.label}>
          Events to check
        </Text>
      )}
      {!compact || expanded.value ? (
        <>
          <Text style={ui.muted}>Check a save that was interrupted before trying it again.</Text>
          <ErrorMessage
            message={
              model.records.value.some((row) => row.error === model.error.value)
                ? null
                : model.error.value
            }
          />
          {model.status.value === "error" ? (
            <Button
              label="Try again"
              kind="quiet"
              accessibilityLabel="Check again"
              disabled={model.busy.value}
              busy={spins("refresh")}
              onPress={() => void pressed.press("refresh", () => model.refresh())}
            />
          ) : null}
          <List {...(compact ? { style: { maxHeight: 300 } } : {})}>
            {model.records.value.map((record) => (
              <View key={record.id} style={{ gap: 8, paddingVertical: 12 }}>
                <Text style={ui.label}>{record.input.title}</Text>
                <Text style={ui.muted}>
                  {eventLocal(record.input.start, record.input.timezone).replace("T", " ")} –{" "}
                  {eventLocal(record.input.end, record.input.timezone).replace("T", " ")} ·{" "}
                  {record.input.timezone}
                </Text>
                {record.input.location ? (
                  <Text style={ui.body}>{record.input.location}</Text>
                ) : null}
                {record.input.attendees ? (
                  <Text style={ui.body}>Who's coming: {record.input.attendees}</Text>
                ) : null}
                <Text accessibilityLiveRegion="polite" style={ui.body}>
                  {record.state === "created"
                    ? record.result?.event
                      ? "Saved."
                      : "Saved, and since removed."
                    : record.state === "cancelled"
                      ? "Not saved. No event was created."
                      : record.state === "checking"
                        ? "Checking…"
                        : record.state === "missing"
                          ? "Not saved yet. Try again, or don't save it."
                          : "Not sure this saved."}
                </Text>
                <ErrorMessage message={record.error} />
                <View style={ui.wrap}>
                  <Button
                    label="Check"
                    kind="quiet"
                    accessibilityLabel={`Check ${record.input.title}`}
                    disabled={model.busy.value}
                    busy={spins(`check:${record.id}`)}
                    onPress={() =>
                      void pressed.press(`check:${record.id}`, () => model.check(record.id))
                    }
                  />
                  {record.state === "missing" ? (
                    <Button
                      label="Try again"
                      accessibilityLabel={`Retry same save ${record.input.title}`}
                      disabled={model.busy.value}
                      busy={spins(`send:${record.id}`)}
                      onPress={() =>
                        void pressed.press(`send:${record.id}`, () => model.send(record.id))
                      }
                    />
                  ) : null}
                  {record.state === "created" || record.state === "cancelled" ? (
                    <Button
                      label="Dismiss"
                      kind="quiet"
                      accessibilityLabel={`Dismiss saved result ${record.input.title}`}
                      disabled={model.busy.value}
                      onPress={() => model.dismiss(record.id)}
                    />
                  ) : (
                    <Button
                      label="Don’t save"
                      kind="danger"
                      accessibilityLabel={`Don’t save ${record.input.title}`}
                      disabled={model.busy.value}
                      busy={spins(`cancel:${record.id}`)}
                      onPress={() =>
                        void pressed.press(`cancel:${record.id}`, () => model.cancel(record.id))
                      }
                    />
                  )}
                </View>
              </View>
            ))}
          </List>
        </>
      ) : null}
    </View>
  );
}
