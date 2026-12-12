import { useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { useCallback } from "react";
import { FlatList, Linking, Pressable, Text, TextInput, View } from "react-native";
import {
  Bell,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Link as LinkIcon,
  PenLine,
  Plus,
  Search,
  Trash2,
  Users,
  Video,
} from "lucide-react-native";
import type { CalendarEvent } from "../../../../src/core/contracts/mail.ts";
import { dateOf, eventLocal, isAllDay, meetingLink } from "../../../../src/core/models/calendar.ts";
import { describeRepeat } from "../../../../src/core/models/event-recurrence.ts";
import type { MobileMailboxModel } from "../../../../src/core/models/mobile-mailbox.ts";
import { ConfirmDialog, IconButton, LoadingLine, PageTitle, Pill, Toast } from "../calm";
import { Button } from "../components";
import { usePressed } from "../pressed";
import { useTheme } from "../styles";
import { CalendarImport } from "./CalendarImport";
import { CalendarList } from "./CalendarList";
import { EventGuests } from "./EventGuests";
import { TimezoneChoice } from "./controls";
import { allDaySummary, eventSummary, monthTitle, weekTitle } from "./format";
import { MonthGrid } from "./MonthGrid";
import { ReminderSettings } from "./ReminderSettings";
import { calendars } from "./services";

/**
 * The calendar section, as web's phone layout: week or month, today and
 * previous/next, search and time zone, then the period's events with their
 * actions. Phones list the week rather than drawing seven hour columns.
 */
export function Agenda({ model }: { model: MobileMailboxModel }) {
  useSignals();
  const { categoryColors, colors, ui } = useTheme(),
    { calendar } = model;
  const removing = useSignal<CalendarEvent | null>(null),
    reminderSettings = useSignal(false),
    calendarList = useSignal(false),
    calendarImport = useSignal(false),
    guestsOf = useSignal<CalendarEvent | null>(null),
    search = useSignal(calendar.query.peek());
  // Which button started the calendar's shared work, so only it spins.
  const pressed = usePressed();
  const openEvent = (id: string) => pressed.press(`open:${id}`, () => model.editEvent(id));
  // Hidden calendars are this person's choice; their events stay loaded.
  useSignalEffect(() => calendar.hideCalendars(calendars.hidden.value));
  const view = calendar.view.value,
    zone = calendar.timezone.value,
    unit = view === "week" ? "week" : "month",
    today = dateOf(new Date().toISOString(), zone);
  const days = calendar.weekDays.value;
  const title =
    view === "week" ? weekTitle(days[0]!.date, days[6]!.date) : monthTitle(calendar.month.value);
  const many = calendars.calendars.value.length > 1;

  const row = ({ item: event }: { item: CalendarEvent }) => {
    const allDay = isAllDay(event),
      shownZone = allDay ? event.timezone : zone,
      color = calendars.of(event.calendarId);
    return (
      <View
        style={{
          flexDirection: "row",
          gap: 14,
          paddingHorizontal: 20,
          paddingVertical: 14,
          borderBottomWidth: 1,
          borderColor: colors.line,
        }}
      >
        <View style={{ width: 40, alignItems: "center" }} importantForAccessibility="no">
          <Text style={[ui.heading, { fontSize: 20 }]}>
            {eventLocal(event.start, shownZone).slice(8, 10)}
          </Text>
          <Text style={[ui.muted, { fontSize: 12 }]}>
            {new Intl.DateTimeFormat(undefined, { month: "short", timeZone: shownZone }).format(
              new Date(event.start),
            )}
          </Text>
        </View>
        <View style={[ui.grow, { gap: 3 }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityHint="Opens the event"
            disabled={calendar.busy.value}
            onPress={() => void openEvent(event.id)}
            style={{ gap: 3 }}
          >
            <Text style={[ui.body, { fontWeight: "600" }]}>{event.title}</Text>
            <Text style={ui.muted}>
              {allDay ? allDaySummary(event) : eventSummary(event, zone)}
              {event.isDemo ? " · Demo" : ""}
            </Text>
            {many ? (
              <View style={[ui.row, { gap: 6 }]}>
                <View
                  style={{
                    width: 9,
                    height: 9,
                    borderRadius: 5,
                    backgroundColor: categoryColors[color.color],
                  }}
                />
                <Text style={ui.muted}>{color.name}</Text>
              </View>
            ) : null}
            {event.recurrence ? (
              <Text style={ui.muted}>{describeRepeat(event.recurrence, event.timezone)}</Text>
            ) : null}
            {!allDay && event.timezone !== zone ? (
              <Text style={ui.muted}>{eventSummary(event, event.timezone)} (event time)</Text>
            ) : null}
            {event.location ? <Text style={ui.muted}>{event.location}</Text> : null}
            {(event.guests?.length ?? 0) > 0 || event.meeting?.cancelled ? (
              <Text style={ui.muted}>
                {[
                  event.guests?.length
                    ? `${event.guests.length} ${event.guests.length === 1 ? "guest" : "guests"}`
                    : "",
                  event.meeting?.cancelled ? "Cancelled by the organizer" : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            ) : null}
            {event.attendees ? <Text style={ui.muted}>Who's coming: {event.attendees}</Text> : null}
          </Pressable>
          <View style={ui.wrap}>
            <Pill
              icon={Users}
              label="Guests"
              accessibilityLabel={`Guests of ${event.title}`}
              disabled={calendar.busy.value}
              onPress={() => (guestsOf.value = event)}
            />
            {meetingLink(event.location) ? (
              <Pill
                icon={Video}
                label="Join meeting"
                accessibilityLabel={`Join meeting for ${event.title}`}
                onPress={() =>
                  void Linking.openURL(meetingLink(event.location)!).catch(() => undefined)
                }
              />
            ) : null}
            {event.sourceMailId ? (
              <Pill
                icon={LinkIcon}
                label="View conversation"
                accessibilityLabel={`View conversation for ${event.title}`}
                onPress={() => void model.openSource(event)}
              />
            ) : null}
          </View>
        </View>
        <View>
          <IconButton
            icon={PenLine}
            size={17}
            label={`Edit event ${event.title}`}
            disabled={calendar.busy.value}
            busy={pressed.busy(`open:${event.id}`, true)}
            onPress={() => void openEvent(event.id)}
          />
          <IconButton
            icon={Trash2}
            size={17}
            label={`Delete event ${event.title}`}
            disabled={calendar.busy.value}
            onPress={() => {
              calendar.error.value = null;
              removing.value = event;
            }}
          />
        </View>
      </View>
    );
  };

  const header = (
    <View style={[ui.content, { paddingBottom: 8 }]}>
      <PageTitle
        title="Calendar"
        right={
          <>
            <IconButton
              icon={CalendarDays}
              label="Calendars"
              onPress={() => (calendarList.value = true)}
            />
            <IconButton
              icon={Bell}
              label="Reminders"
              onPress={() => (reminderSettings.value = true)}
            />
          </>
        }
      />
      <Pill icon={Plus} label="New event" tone="accent" onPress={() => model.createEvent()} />
      <View style={[ui.row, { gap: 2 }]}>
        <Text
          accessibilityRole="header"
          style={[ui.heading, ui.grow, { fontSize: 17 }]}
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.85}
        >
          {title}
        </Text>
        <Pill label="Today" onPress={() => calendar.today()} />
        <IconButton
          icon={ChevronLeft}
          label={`Previous ${unit}`}
          onPress={() => calendar.step(-1)}
        />
        <IconButton icon={ChevronRight} label={`Next ${unit}`} onPress={() => calendar.step(1)} />
      </View>
      {/* One pill-shaped Week/Month switch, as web's segmented control. */}
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel="Calendar view"
        style={{
          flexDirection: "row",
          alignSelf: "flex-start",
          padding: 3,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: colors.line,
          backgroundColor: colors.surface,
        }}
      >
        {(["week", "month"] as const).map((option) => (
          <Pressable
            key={option}
            accessibilityRole="radio"
            accessibilityState={{ checked: view === option }}
            onPress={() => calendar.setView(option)}
            style={{
              minHeight: 38,
              minWidth: 76,
              paddingHorizontal: 16,
              borderRadius: 999,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: view === option ? colors.selection : "transparent",
            }}
          >
            <Text
              style={{
                fontSize: 15,
                fontWeight: view === option ? "600" : "500",
                color: view === option ? colors.accent : colors.ink,
              }}
            >
              {option === "week" ? "Week" : "Month"}
            </Text>
          </Pressable>
        ))}
      </View>
      <View style={ui.row}>
        <View
          style={[
            ui.row,
            ui.grow,
            ui.input,
            { gap: 8, paddingVertical: 0, borderRadius: 999, minHeight: 44 },
          ]}
        >
          <Search size={16} color={colors.muted} strokeWidth={1.8} />
          <TextInput
            accessibilityLabel="Search events"
            placeholder="Title, place or person"
            placeholderTextColor={colors.muted}
            value={search.value}
            onChangeText={(text) => (search.value = text)}
            onSubmitEditing={() => calendar.search(search.peek())}
            returnKeyType="search"
            autoCapitalize="none"
            style={[ui.grow, { color: colors.ink, fontSize: 16, minHeight: 44 }]}
          />
        </View>
        {calendar.query.value && !search.value ? (
          <Pill label="Clear" onPress={() => calendar.search("")} />
        ) : (
          <Pill label="Search" onPress={() => calendar.search(search.peek())} />
        )}
      </View>
      <TimezoneChoice
        label="Calendar time zone"
        value={zone}
        onChange={(next) => calendar.setTimezone(next)}
      />
      {calendar.error.value && !removing.value ? (
        <View accessibilityRole="alert" style={[ui.alert, ui.row, { flexWrap: "wrap" }]}>
          <Text style={[ui.grow, { color: colors.danger, lineHeight: 21 }]}>
            {calendar.error.value}
          </Text>
          <Pressable
            accessibilityRole="button"
            hitSlop={12}
            onPress={() => void calendar.load()}
            style={{ minHeight: 32, justifyContent: "center" }}
          >
            <Text
              style={{ color: colors.danger, fontWeight: "600", textDecorationLine: "underline" }}
            >
              Try again
            </Text>
          </Pressable>
        </View>
      ) : null}
      {calendar.status.value === "loading" ? <LoadingLine label="Loading calendar…" /> : null}
      {view === "month" ? <MonthGrid model={calendar} today={today} /> : null}
      <Text accessibilityRole="header" style={[ui.heading, { marginTop: 8 }]}>
        {view === "week" ? "This week" : "This month"}
      </Text>
    </View>
  );

  const dismissNotice = useCallback(() => (calendar.notice.value = ""), [calendar]);
  const event = removing.value;
  const repeats = Boolean(event?.recurrence && event.occurrence);
  const remove = async (scope?: "this" | "following" | "all") => {
    if (event && (await calendar.remove(event.id, scope))) {
      removing.value = null;
      void model.mail.reloadLinkedEvents();
    }
  };
  return (
    <View style={ui.screen}>
      <FlatList
        data={calendar.agenda.value}
        keyExtractor={(item) => item.id}
        // Rows read these outside the list's data; a change re-renders them.
        extraData={[calendar.busy.value, zone, calendars.calendars.value, categoryColors]}
        refreshing={false}
        onRefresh={() => void calendar.load()}
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={header}
        renderItem={row}
        ListEmptyComponent={
          calendar.status.value === "ready" && !calendar.nextCursor.value ? (
            <Text style={[ui.muted, { paddingHorizontal: 20 }]}>
              {calendar.query.value
                ? `No matching events this ${unit}.`
                : `Nothing planned this ${unit}.`}
            </Text>
          ) : null
        }
        ListFooterComponent={
          calendar.nextCursor.value ? (
            <View style={[ui.content, { paddingBottom: 40 }]}>
              <Pill
                label="Load more events"
                disabled={calendar.busy.value || calendar.status.value === "loading"}
                busy={calendar.busy.value && pressed.busy("more", true)}
                onPress={() => void pressed.press("more", () => calendar.more())}
              />
            </View>
          ) : (
            <View style={{ height: 40 }} />
          )
        }
      />
      {event ? (
        <ConfirmDialog
          title={`Remove event ${event.title}?`}
          body={
            repeats
              ? "This event repeats. Choose which events to remove; conversations are kept."
              : "Its conversation is kept."
          }
          confirmLabel={repeats ? "This event" : "Remove event"}
          cancelLabel="Keep event"
          danger
          busy={calendar.busy.value && pressed.busy("remove", true)}
          error={calendar.error.value}
          onConfirm={() => void pressed.press("remove", () => remove(repeats ? "this" : undefined))}
          onCancel={() => (removing.value = null)}
        >
          {event.meeting?.role === "organizer" &&
          event.meeting.sentSequence !== null &&
          !event.meeting.cancelled ? (
            <View style={{ gap: 8 }}>
              <Text style={ui.body}>Guests were invited. Tell them before removing it.</Text>
              <Pill
                label="Send a cancellation"
                onPress={() => {
                  removing.value = null;
                  guestsOf.value = event;
                }}
              />
            </View>
          ) : null}
          {repeats ? (
            // The wider reaches stack with the dialog's actions, also in quiet red.
            <View style={{ gap: 8 }}>
              {(
                [
                  ["following", "This and following"],
                  ["all", "All events"],
                ] as const
              ).map(([scope, label]) => (
                <Button
                  key={scope}
                  label={label}
                  kind="danger"
                  wide
                  disabled={calendar.busy.value}
                  busy={calendar.busy.value && pressed.busy(scope, true)}
                  onPress={() => void pressed.press(scope, () => remove(scope))}
                />
              ))}
            </View>
          ) : null}
        </ConfirmDialog>
      ) : null}
      {calendarList.value ? (
        <CalendarList
          close={() => (calendarList.value = false)}
          onImport={() => {
            calendarList.value = false;
            calendarImport.value = true;
          }}
        />
      ) : null}
      {calendarImport.value ? (
        <CalendarImport
          zone={zone}
          close={() => (calendarImport.value = false)}
          imported={() => void calendar.load()}
        />
      ) : null}
      {guestsOf.value ? (
        <EventGuests
          key={guestsOf.value.id}
          event={guestsOf.value}
          close={() => (guestsOf.value = null)}
          onChanged={() => {
            void calendar.load();
            void model.mail.reloadLinkedEvents();
          }}
        />
      ) : null}
      {reminderSettings.value ? (
        <ReminderSettings close={() => (reminderSettings.value = false)} />
      ) : null}
      {/* Confirmations ("Event removed…") float and fade, as on web. */}
      <Toast message={calendar.notice.value} dismiss={dismissNotice} />
    </View>
  );
}
