import { useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Platform, Pressable, Text, View } from "react-native";
import DateTimePicker from "@react-native-community/datetimepicker";
import {
  choiceTime,
  laterLabel,
  scheduleChoices,
  UNDO_SEND_WINDOWS,
  type LaterChoice,
} from "../../../../../src/core/mail-later.ts";
import { Pill } from "../../calm";
import { useTheme } from "../../styles";
import { setUndoSendSeconds, undoSendSeconds } from "./send-preferences";

/**
 * Schedule send: a few preset times, a picked date and time, and the device's
 * undo-send window. The native counterpart of the web LaterMenu (ADR 0218).
 */
export function LaterPanel({
  onPick,
  close,
  disabled,
}: {
  onPick: (at: number) => void;
  close: () => void;
  disabled?: boolean;
}) {
  useSignals();
  const { colors, ui } = useTheme();
  const choices = useSignal<LaterChoice[]>(scheduleChoices());
  const custom = useSignal(choices.value[0]?.at ?? Date.now() + 3_600_000),
    picker = useSignal<"date" | "time" | null>(null),
    problem = useSignal("");
  function pick(at: number) {
    if (!Number.isFinite(at) || at <= Date.now()) {
      problem.value = "Pick a time in the future.";
      return;
    }
    close();
    onPick(at);
  }
  return (
    <View style={{ gap: 10 }} accessibilityLabel="Schedule send">
      <Text accessibilityRole="header" style={ui.label}>
        Schedule send
      </Text>
      {choices.value.map((choice) => (
        <Pressable
          key={choice.at}
          accessibilityRole="button"
          accessibilityLabel={`${choice.label}, ${choiceTime(choice.at)}`}
          accessibilityState={{ disabled: Boolean(disabled) }}
          disabled={disabled}
          onPress={() => pick(choice.at)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            minHeight: 44,
            paddingHorizontal: 12,
            borderRadius: 12,
            backgroundColor: pressed ? colors.selection : "transparent",
            opacity: disabled ? 0.5 : 1,
          })}
        >
          <Text style={[ui.body, ui.grow]}>{choice.label}</Text>
          <Text style={ui.muted}>{choiceTime(choice.at)}</Text>
        </Pressable>
      ))}
      <View style={[ui.row, { flexWrap: "wrap" }]}>
        <Text style={ui.muted}>Send at {laterLabel(custom.value)}</Text>
        <Pill label="Date" disabled={disabled} onPress={() => (picker.value = "date")} />
        <Pill label="Time" disabled={disabled} onPress={() => (picker.value = "time")} />
        <Pill label="Set" tone="accent" disabled={disabled} onPress={() => pick(custom.peek())} />
      </View>
      {picker.value ? (
        <View>
          <DateTimePicker
            value={new Date(custom.value)}
            mode={picker.value}
            minimumDate={picker.value === "date" ? new Date() : undefined}
            display={Platform.OS === "ios" ? "spinner" : "default"}
            onDismiss={() => (picker.value = null)}
            onValueChange={(_event, date) => {
              const mode = picker.peek();
              if (!mode) return;
              const next = new Date(custom.peek());
              if (mode === "date")
                next.setFullYear(date.getFullYear(), date.getMonth(), date.getDate());
              else next.setHours(date.getHours(), date.getMinutes(), 0, 0);
              custom.value = next.getTime();
              problem.value = "";
              if (Platform.OS !== "ios") picker.value = null;
            }}
          />
          {Platform.OS === "ios" ? (
            <Pill label="Done" onPress={() => (picker.value = null)} />
          ) : null}
        </View>
      ) : null}
      {problem.value ? (
        <Text accessibilityRole="alert" style={ui.alert}>
          {problem.value}
        </Text>
      ) : null}
      <Text style={ui.label}>Undo send</Text>
      <View style={ui.wrap}>
        {UNDO_SEND_WINDOWS.map((seconds) => (
          <Pill
            key={seconds}
            label={seconds ? `${seconds}s` : "Off"}
            accessibilityLabel={seconds ? `Undo send for ${seconds} seconds` : "Undo send off"}
            selected={undoSendSeconds.value === seconds}
            onPress={() => setUndoSendSeconds(seconds)}
          />
        ))}
      </View>
    </View>
  );
}
