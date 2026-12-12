import { useState } from "react";
import type { Signal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, TextInput, View } from "react-native";
import { WEEKDAYS } from "../../../../src/core/icalendar/index.ts";
import {
  NO_REPEAT,
  type RepeatChoice,
  type RepeatKind,
  repeatDayName,
} from "../../../../src/core/models/event-recurrence.ts";
import { Pill } from "../calm";
import { useTheme } from "../styles";
import { Choices, DateTimeFields } from "./controls";

const REPEAT_UNITS = {
  daily: "days",
  weekly: "weeks",
  monthly: "months",
  yearly: "years",
} as const;

function NumberField({
  label,
  value,
  max,
  onChange,
  unit,
  disabled,
}: {
  label: string;
  value: number;
  max: number;
  onChange: (value: number) => void;
  unit?: string;
  disabled?: boolean;
}) {
  const { colors, ui } = useTheme();
  return (
    <View>
      <Text style={ui.label}>{label}</Text>
      <View style={ui.row}>
        <TextInput
          accessibilityLabel={unit ? `${label} (${unit})` : label}
          keyboardType="number-pad"
          maxLength={String(max).length}
          editable={!disabled}
          value={Number.isFinite(value) && value > 0 ? String(value) : ""}
          onChangeText={(text) => onChange(Number(text.replace(/\D/g, "")) || 0)}
          placeholderTextColor={colors.muted}
          style={[ui.input, { width: 88 }]}
        />
        {unit ? <Text style={ui.body}>{unit}</Text> : null}
      </View>
    </View>
  );
}

/** Web's Repeat choices: kind, interval, weekdays and how the series ends. */
export function RepeatFields({
  repeat,
  disabled,
}: {
  repeat: Signal<RepeatChoice>;
  disabled?: boolean;
}) {
  useSignals();
  const { ui } = useTheme();
  // A rule the editor cannot express stays selectable as it was saved.
  const [custom] = useState(() => (repeat.peek().kind === "other" ? repeat.peek().rule : null));
  const set = (change: Partial<RepeatChoice>) => (repeat.value = { ...repeat.peek(), ...change });
  const choice = repeat.value;
  const kinds: (readonly [RepeatKind, string])[] = [
    ["none", "Does not repeat"],
    ["daily", "Daily"],
    ["weekly", "Weekly"],
    ["monthly", "Monthly"],
    ["yearly", "Yearly"],
    ...(custom ? ([["other", "Custom rule"]] as const) : []),
  ];
  return (
    <View style={{ gap: 14 }}>
      <Choices
        label="Repeat"
        value={choice.kind}
        options={kinds}
        disabled={disabled}
        onChange={(kind) => set(kind === "other" ? { ...NO_REPEAT, kind, rule: custom } : { kind })}
      />
      {choice.kind !== "none" && choice.kind !== "other" ? (
        <>
          <NumberField
            label="Every"
            unit={REPEAT_UNITS[choice.kind]}
            value={choice.every}
            max={999}
            disabled={disabled}
            onChange={(every) => set({ every })}
          />
          {choice.kind === "weekly" ? (
            <View accessibilityLabel="On these days">
              <Text style={ui.label}>On</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {WEEKDAYS.map((day) => (
                  <Pill
                    key={day}
                    label={repeatDayName(day)}
                    selected={choice.days.includes(day)}
                    disabled={disabled}
                    onPress={() =>
                      set({
                        days: choice.days.includes(day)
                          ? choice.days.filter((item) => item !== day)
                          : [...choice.days, day],
                      })
                    }
                  />
                ))}
              </View>
            </View>
          ) : null}
          <Choices
            label="Ends"
            value={choice.ends}
            disabled={disabled}
            options={[
              ["never", "Never"],
              ["on", "On a date"],
              ["after", "After a number of times"],
            ]}
            onChange={(ends) =>
              // The picker shows today; store it so an untouched date still saves.
              set(
                ends === "on" && !repeat.peek().until
                  ? { ends, until: new Date().toISOString().slice(0, 10) }
                  : { ends },
              )
            }
          />
          {choice.ends === "on" ? (
            <DateTimeFields
              label="Last day"
              dateOnly
              disabled={disabled}
              value={choice.until || new Date().toISOString().slice(0, 10)}
              onChange={(until) => set({ until })}
            />
          ) : null}
          {choice.ends === "after" ? (
            <NumberField
              label="Times"
              value={choice.count}
              max={730}
              disabled={disabled}
              onChange={(count) => set({ count })}
            />
          ) : null}
        </>
      ) : null}
    </View>
  );
}
