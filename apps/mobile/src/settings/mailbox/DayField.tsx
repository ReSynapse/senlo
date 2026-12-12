import { useState } from "react";
import { Platform, Text, View } from "react-native";
import DateTimePicker from "@react-native-community/datetimepicker";
import { CalendarDays } from "lucide-react-native";
import { Pill } from "../../calm";
import { useTheme } from "../../styles";
import { autoReplyClock, dayLabel } from "./clock";

const noon = (date: string, zone: string) =>
  new Date(autoReplyClock.startOfDay(date, zone) + 12 * 3_600_000);

/**
 * An optional day in `zone`: web's `<input type="date">`. Empty reads
 * `emptyLabel`; Clear empties it again.
 */
export function DayField({
  label,
  emptyLabel,
  value,
  min,
  zone,
  disabled,
  onChange,
}: {
  label: string;
  emptyLabel: string;
  value: string;
  min?: string;
  zone: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const { ui } = useTheme();
  const [open, setOpen] = useState(false);
  let picked: Date, minimum: Date | undefined;
  try {
    picked = value ? noon(value, zone) : min ? noon(min, zone) : new Date();
    minimum = min ? noon(min, zone) : undefined;
  } catch {
    picked = new Date();
    minimum = undefined;
  }
  return (
    <View style={{ gap: 6 }}>
      <Text style={ui.label}>{label}</Text>
      <View style={ui.wrap}>
        <Pill
          icon={CalendarDays}
          label={value ? dayLabel(value) : emptyLabel}
          accessibilityLabel={`${label}: ${value ? dayLabel(value) : emptyLabel}`}
          selected={open}
          disabled={disabled}
          onPress={() => setOpen(!open)}
        />
        {value ? (
          <Pill
            label="Clear"
            accessibilityLabel={`Clear ${label.toLowerCase()}`}
            disabled={disabled}
            onPress={() => {
              setOpen(false);
              onChange("");
            }}
          />
        ) : null}
      </View>
      {open && !disabled ? (
        <View>
          <DateTimePicker
            value={picked}
            mode="date"
            minimumDate={minimum}
            display={Platform.OS === "ios" ? "inline" : "default"}
            timeZoneName={zone}
            onDismiss={() => setOpen(false)}
            onValueChange={(_event, date) => {
              try {
                onChange(autoReplyClock.dateOf(date.getTime(), zone));
              } catch {
                // An unreadable zone keeps the saved day; the save explains it.
              }
              if (Platform.OS !== "ios") setOpen(false);
            }}
          />
          {Platform.OS === "ios" ? <Pill label="Done" onPress={() => setOpen(false)} /> : null}
        </View>
      ) : null}
    </View>
  );
}
