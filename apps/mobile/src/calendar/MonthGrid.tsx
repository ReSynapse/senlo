import { useComputed } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Pressable, Text, View } from "react-native";
import type { CalendarEvent } from "../../../../src/core/contracts/mail.ts";
import {
  eventLocal,
  isAllDay,
  overlaps,
  type CalendarModel,
} from "../../../../src/core/models/calendar.ts";
import { useTheme } from "../styles";
import { dayLabel } from "./format";
import { calendars } from "./services";

const WEEKDAY_LABELS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];
const SHOWN = 2;

/**
 * The month as web's phone layout shows it: open paper with a hairline above
 * each week, seven narrow columns whose events read as coloured bars without
 * times. A day opens its week, where every event is listed with its actions.
 */
export function MonthGrid({ model, today }: { model: CalendarModel; today: string }) {
  useSignals();
  const { categoryColors, colors, toneColors, ui } = useTheme();
  // Each event is read once, not once per day.
  const byDay = useComputed(() => {
    const read = model.events.value.map((event) => {
      if (!isAllDay(event)) return { event, dates: null };
      return {
        event,
        dates: [
          eventLocal(event.start, event.timezone).slice(0, 10),
          eventLocal(event.end, event.timezone).slice(0, 10),
        ] as const,
      };
    });
    return model.days.value.map((day) => ({
      day,
      events: read
        .filter(({ event, dates }) =>
          dates ? dates[0] <= day.date && day.date < dates[1] : overlaps(event, day.start, day.end),
        )
        .map((item) => ({ event: item.event, allDay: item.dates !== null })),
    }));
  });
  const chip = (event: CalendarEvent, allDay: boolean) => {
    const color = calendars.of(event.calendarId).color;
    return (
      <Text
        key={event.id}
        numberOfLines={1}
        style={{
          fontSize: 12,
          lineHeight: 16,
          paddingHorizontal: 3,
          borderRadius: 4,
          overflow: "hidden",
          color: allDay ? colors.surface : categoryColors[color],
          backgroundColor: allDay ? categoryColors[color] : toneColors[color],
        }}
      >
        {event.title}
      </Text>
    );
  };
  return (
    <View accessibilityLabel="Month calendar">
      <View style={{ flexDirection: "row" }}>
        {WEEKDAY_LABELS.map((label) => (
          <Text
            key={label}
            importantForAccessibility="no"
            style={[
              ui.muted,
              { flex: 1, textAlign: "center", fontSize: 12, letterSpacing: 0.4, paddingBottom: 6 },
            ]}
          >
            {label}
          </Text>
        ))}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        {byDay.value.map(({ day, events }) => {
          const isToday = day.date === today;
          return (
            <Pressable
              key={day.date}
              accessibilityRole="button"
              accessibilityLabel={`Show the week of ${dayLabel(day.date)}${
                events.length
                  ? `, ${events.length} ${events.length === 1 ? "event" : "events"}`
                  : ""
              }`}
              onPress={() => model.openDay(day.date)}
              style={({ pressed }) => ({
                width: `${100 / 7}%`,
                minHeight: 74,
                padding: 3,
                gap: 2,
                borderTopWidth: 1,
                borderColor: colors.line,
                backgroundColor: pressed ? colors.selection : "transparent",
              })}
            >
              <View
                style={{
                  alignSelf: "flex-start",
                  minWidth: 22,
                  height: 22,
                  borderRadius: 11,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: isToday ? colors.accent : "transparent",
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: isToday ? "700" : "500",
                    color: isToday ? colors.accentInk : day.outside ? colors.muted : colors.ink,
                    opacity: day.outside && !isToday ? 0.6 : 1,
                  }}
                >
                  {day.day}
                </Text>
              </View>
              {events.slice(0, SHOWN).map(({ event, allDay }) => chip(event, allDay))}
              {events.length > SHOWN ? (
                <Text style={{ fontSize: 12, color: colors.muted }}>+{events.length - SHOWN}</Text>
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
