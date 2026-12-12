/** Small calendar controls: choices, switches, colours, time zones, dates and reminders. */
import { useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Platform, Pressable, Switch, Text, TextInput, View } from "react-native";
import DateTimePicker from "@react-native-community/datetimepicker";
import { Check, Globe, X } from "lucide-react-native";
import { CALENDAR_COLORS, type CalendarColor } from "../../../../src/core/contracts/calendars.ts";
import {
  MAX_EVENT_REMINDERS,
  REMINDER_OFFSETS,
  normalizeReminders,
  reminderLabel,
} from "../../../../src/core/calendar-reminders.ts";
import { IconButton, Pill } from "../calm";
import { useTheme } from "../styles";
import { COLOR_LABELS, formDate, formTime, knownTimezone, timezones } from "./format";

/** One choice among a few, as a wrapping row of pills. */
export function Choices<T extends string | number>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  const { ui } = useTheme();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label}>
      <Text style={ui.label}>{label}</Text>
      <View style={ui.wrap}>
        {options.map(([option, text]) => (
          <Pill
            key={String(option)}
            label={text}
            selected={value === option}
            disabled={disabled}
            onPress={() => onChange(option)}
          />
        ))}
      </View>
    </View>
  );
}

/** A labelled switch row, the native form of web's checkbox choices. */
export function Toggle({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  const { colors, ui } = useTheme();
  return (
    <View style={[ui.row, { minHeight: 44 }]}>
      <Text style={[ui.body, ui.grow]}>{label}</Text>
      <Switch
        accessibilityLabel={label}
        value={value}
        disabled={disabled}
        onValueChange={onChange}
        trackColor={{ true: colors.accent, false: colors.line }}
      />
    </View>
  );
}

/** The five calendar colours as round swatches. */
export function ColorChoice({
  value,
  onChange,
  label,
}: {
  value: CalendarColor;
  onChange: (color: CalendarColor) => void;
  label: string;
}) {
  const { categoryColors, colors } = useTheme();
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      style={{ flexDirection: "row", gap: 4 }}
    >
      {CALENDAR_COLORS.map((color) => (
        <Pressable
          key={color}
          accessibilityRole="radio"
          accessibilityLabel={COLOR_LABELS[color]}
          accessibilityState={{ checked: value === color }}
          onPress={() => onChange(color)}
          style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <View
            style={{
              width: 28,
              height: 28,
              borderRadius: 14,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: categoryColors[color],
              borderWidth: value === color ? 2 : 0,
              borderColor: colors.ink,
            }}
          >
            {value === color ? <Check size={15} color={colors.surface} strokeWidth={2.4} /> : null}
          </View>
        </Pressable>
      ))}
    </View>
  );
}

/**
 * A time zone: one quiet pill that opens a search over the zones this device
 * knows. A typed zone the device can format is offered too.
 */
export function TimezoneChoice({
  value,
  onChange,
  label,
  disabled,
}: {
  value: string;
  onChange: (zone: string) => void;
  label: string;
  disabled?: boolean;
}) {
  useSignals();
  const { colors, ui } = useTheme();
  const open = useSignal(false),
    query = useSignal("");
  const text = query.value.trim().toLowerCase();
  const matches = timezones
    .filter(
      (zone) => !text || zone.toLowerCase().replace(/_/g, " ").includes(text.replace(/_/g, " ")),
    )
    .slice(0, 12);
  const typed = query.value.trim();
  return (
    <View style={{ gap: 8 }}>
      <Pill
        icon={Globe}
        label={value}
        accessibilityLabel={`${label}: ${value}. Change`}
        disabled={disabled}
        selected={open.value}
        onPress={() => {
          open.value = !open.value;
          query.value = "";
        }}
      />
      {open.value ? (
        <View style={{ gap: 4 }}>
          <TextInput
            accessibilityLabel={`Search ${label.toLowerCase()}`}
            placeholder="City or region"
            placeholderTextColor={colors.muted}
            value={query.value}
            onChangeText={(next) => (query.value = next)}
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus
            style={ui.input}
          />
          {matches.map((zone) => (
            <Pressable
              key={zone}
              accessibilityRole="button"
              accessibilityState={{ selected: zone === value }}
              onPress={() => {
                onChange(zone);
                open.value = false;
              }}
              style={({ pressed }) => ({
                minHeight: 44,
                justifyContent: "center",
                paddingHorizontal: 12,
                borderRadius: 10,
                backgroundColor: pressed || zone === value ? colors.selection : "transparent",
              })}
            >
              <Text style={ui.body}>{zone.replace(/_/g, " ")}</Text>
            </Pressable>
          ))}
          {!matches.length && knownTimezone(typed) ? (
            <Pill
              label={`Use ${typed}`}
              onPress={() => {
                onChange(typed);
                open.value = false;
              }}
            />
          ) : null}
          {!matches.length && !knownTimezone(typed) ? (
            <Text style={ui.muted}>No time zone matches.</Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * A date or a wall-clock time of a form value (`YYYY-MM-DD` or
 * `YYYY-MM-DDTHH:mm`). The picker works in UTC so the wall clock is edited as
 * written; the form converts it with the event's own zone when it saves.
 */
export function DateTimeFields({
  label,
  value,
  onChange,
  dateOnly,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  dateOnly?: boolean;
  disabled?: boolean;
}) {
  useSignals();
  const { ui } = useTheme();
  const mode = useSignal<"date" | "time" | null>(null);
  const date = value.slice(0, 10),
    time = dateOnly ? "" : value.slice(11, 16) || "00:00";
  let picked = new Date(`${date}T${time || "12:00"}:00Z`);
  if (Number.isNaN(picked.getTime())) picked = new Date();
  return (
    <View style={{ gap: 8 }}>
      <Text style={ui.label}>{label}</Text>
      <View style={ui.wrap}>
        <Pill
          label={formDate(date)}
          accessibilityLabel={`${label} date: ${formDate(date)}. Change`}
          selected={mode.value === "date"}
          disabled={disabled}
          onPress={() => (mode.value = mode.peek() === "date" ? null : "date")}
        />
        {dateOnly ? null : (
          <Pill
            label={formTime(value)}
            accessibilityLabel={`${label} time: ${formTime(value)}. Change`}
            selected={mode.value === "time"}
            disabled={disabled}
            onPress={() => (mode.value = mode.peek() === "time" ? null : "time")}
          />
        )}
      </View>
      {mode.value && !disabled ? (
        <View>
          <DateTimePicker
            value={picked}
            mode={mode.value}
            display={Platform.OS === "ios" ? "spinner" : "default"}
            timeZoneName="UTC"
            onDismiss={() => (mode.value = null)}
            onValueChange={(_event, next) => {
              const current = mode.peek();
              if (!current) return;
              const iso = next.toISOString();
              if (dateOnly) onChange(iso.slice(0, 10));
              else
                onChange(
                  current === "date"
                    ? `${iso.slice(0, 10)}T${time}`
                    : `${date}T${iso.slice(11, 16)}`,
                );
              if (Platform.OS !== "ios") mode.value = null;
            }}
          />
          {Platform.OS === "ios" ? <Pill label="Done" onPress={() => (mode.value = null)} /> : null}
        </View>
      ) : null}
    </View>
  );
}

/** Reminder offsets: each one a pill that opens its choices, with Add and Remove. */
export function ReminderFields({
  value,
  onChange,
  label,
  disabled,
}: {
  value: number[];
  onChange: (next: number[]) => void;
  /** Names the group, for example "Reminders". */
  label: string;
  disabled?: boolean;
}) {
  useSignals();
  const { ui } = useTheme();
  const editing = useSignal<number | null>(null);
  const free = REMINDER_OFFSETS.filter((offset) => !value.includes(offset));
  const set = (next: number[]) => onChange(normalizeReminders(next));
  return (
    <View accessibilityLabel={label} style={{ gap: 8 }}>
      <Text style={ui.label}>{label}</Text>
      {value.length === 0 ? <Text style={ui.muted}>No reminder.</Text> : null}
      {value.map((offset, index) => (
        <View key={offset} style={{ gap: 6 }}>
          <View style={ui.row}>
            <Pill
              label={reminderLabel(offset)}
              accessibilityLabel={`Reminder ${index + 1}: ${reminderLabel(offset)}. Change`}
              selected={editing.value === offset}
              disabled={disabled}
              onPress={() => (editing.value = editing.peek() === offset ? null : offset)}
            />
            <IconButton
              icon={X}
              size={16}
              label={`Remove reminder ${index + 1}`}
              disabled={disabled}
              onPress={() => {
                editing.value = null;
                set(value.filter((item) => item !== offset));
              }}
            />
          </View>
          {editing.value === offset && !disabled ? (
            <View style={ui.wrap}>
              {free.map((option) => (
                <Pill
                  key={option}
                  label={reminderLabel(option)}
                  onPress={() => {
                    editing.value = null;
                    set(value.map((item) => (item === offset ? option : item)));
                  }}
                />
              ))}
            </View>
          ) : null}
        </View>
      ))}
      {value.length < MAX_EVENT_REMINDERS && free.length > 0 ? (
        <Pill
          label="Add reminder"
          disabled={disabled}
          onPress={() => set([...value, free.includes(10) ? 10 : free[0]!])}
        />
      ) : null}
    </View>
  );
}
