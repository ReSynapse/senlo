import { useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { Button, Sheet } from "../components";
import { useTheme } from "../styles";
import { ReminderFields, Toggle } from "./controls";
import { reminders } from "./services";

/** Your reminder choices for the calendar (ADR 0239). */
export function ReminderSettings({ close }: { close: () => void }) {
  useSignals();
  const { ui } = useTheme();
  const current = reminders.settings.peek();
  const inApp = useSignal(current?.inApp ?? true),
    email = useSignal(current?.email ?? true),
    defaults = useSignal<number[]>([...(current?.defaultReminders ?? [10])]);
  return (
    <Sheet
      title="Reminders"
      close={close}
      error={reminders.error.value}
      footer={
        <View style={[ui.row, { justifyContent: "flex-end" }]}>
          <Button label="Cancel" kind="quiet" disabled={reminders.busy.value} onPress={close} />
          <Button
            label="Save"
            busy={reminders.busy.value}
            onPress={async () => {
              const saved = await reminders.save({
                inApp: inApp.peek(),
                email: email.peek(),
                defaultReminders: defaults.peek(),
              });
              if (saved) close();
            }}
          />
        </View>
      }
    >
      <Toggle
        label="Show reminders in the app"
        value={inApp.value}
        onChange={(value) => (inApp.value = value)}
      />
      <Toggle
        label="Email me reminders"
        value={email.value}
        onChange={(value) => (email.value = value)}
      />
      <Text style={ui.muted}>
        Email goes to your account address. Reminders in the app show while it is open.
      </Text>
      <ReminderFields
        label="For new events"
        value={defaults.value}
        onChange={(next) => (defaults.value = next)}
      />
    </Sheet>
  );
}
