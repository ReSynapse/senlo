import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { Bell, X } from "lucide-react-native";
import { isAllDayEvent } from "../../../../src/core/calendar-reminders.ts";
import type { UpcomingReminder } from "../../../../src/core/contracts/calendar-reminders.ts";
import { IconButton, Pill } from "../calm";
import { useTheme } from "../styles";
import { reminders } from "./services";

/** "Today 10:00" in the viewer's own zone. */
function when(reminder: UpcomingReminder) {
  const start = new Date(reminder.start);
  if (isAllDayEvent(reminder))
    return `${new Intl.DateTimeFormat(undefined, {
      timeZone: reminder.timezone,
      weekday: "short",
      day: "numeric",
      month: "short",
    }).format(start)}, all day`;
  const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(
    start,
  );
  if (start.toDateString() === new Date().toDateString()) return `Today ${time}`;
  return `${new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
  }).format(start)} ${time}`;
}

/**
 * Calendar reminders that are due, shown until dismissed (ADR 0239). The web
 * app shows them above the mail list; the shell mounts this outside the
 * calendar with `openCalendar`.
 */
export function ReminderNotices({ openCalendar }: { openCalendar?: () => void }) {
  useSignals();
  const { colors, ui } = useTheme();
  const due = reminders.due.value;
  if (!due.length) return null;
  return (
    <View style={{ paddingHorizontal: 16, paddingTop: 8, gap: 6 }}>
      {due.map((reminder) => (
        <View
          key={`${reminder.eventId}:${reminder.offset}:${reminder.dueAt}`}
          accessibilityRole="summary"
          accessibilityLiveRegion="polite"
          style={[
            ui.row,
            {
              alignItems: "flex-start",
              paddingLeft: 14,
              borderRadius: 16,
              backgroundColor: colors.selection,
            },
          ]}
        >
          <View style={{ paddingTop: 13 }}>
            <Bell size={16} color={colors.accent} strokeWidth={1.8} />
          </View>
          {/* The text gets the row; the action sits on its own line under it. */}
          <View style={[ui.grow, { paddingVertical: 10, gap: 6 }]}>
            <Text style={[ui.body, { fontSize: 15, lineHeight: 21 }]}>
              <Text style={{ fontWeight: "600" }}>{reminder.title}</Text> · {when(reminder)}
              {reminder.location ? ` · ${reminder.location}` : ""}
            </Text>
            {openCalendar ? <Pill label="Open calendar" onPress={openCalendar} /> : null}
          </View>
          <IconButton
            icon={X}
            size={16}
            label={`Dismiss reminder for ${reminder.title}`}
            onPress={() => reminders.dismiss(reminder)}
          />
        </View>
      ))}
    </View>
  );
}
