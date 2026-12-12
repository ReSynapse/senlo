import { useEffect, useRef } from "react";
import { useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Pressable, Text, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { Check, Download, Link as LinkIcon, Pencil, Trash2 } from "lucide-react-native";
import { errorMessage } from "../../../../src/core/api/client.ts";
import {
  DEFAULT_CALENDAR_COLOR,
  MAX_CALENDARS,
  type Calendar,
  type CalendarColor,
} from "../../../../src/core/contracts/calendars.ts";
import { Button, Field, Sheet } from "../components";
import { nativeFilesPort } from "../native-files";
import { ConfirmDialog, IconButton, Pill } from "../calm";
import { usePressed } from "../pressed";
import { useTheme } from "../styles";
import { ColorChoice } from "./controls";
import { calendars } from "./services";

/** Saves a calendar as an `.ics` file through the share sheet, as web's export
 * link downloads it (ADR 0238). */
async function exportCalendar(calendar: Calendar, isCurrent: () => boolean) {
  const file = await calendars.exportFile(calendar);
  if (!file || !isCurrent()) return;
  try {
    const staged = await nativeFilesPort.stage(file.filename, new TextEncoder().encode(file.ics));
    try {
      await staged.share(isCurrent);
    } finally {
      await staged.dispose();
    }
    if (isCurrent())
      calendars.notice.value = file.truncated
        ? `Exported the first events of ${calendar.name}; it holds more than one file can.`
        : `Exported ${calendar.name}.`;
  } catch (caught) {
    if (isCurrent()) calendars.error.value = errorMessage(caught);
  }
}

/** Your calendars: which ones show, and their names and colours (ADR 0237). Each calendar exports as a
 * file or shows in other apps through a private address (ADR 0238). */
export function CalendarList({
  close,
  onImport,
}: {
  close: () => void;
  /** Opens the file import in place of this list. */
  onImport: () => void;
}) {
  useSignals();
  const { categoryColors, colors, ui } = useTheme();
  useEffect(() => calendars.dismiss(), []);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const editing = useSignal<Calendar | null>(null),
    removing = useSignal<Calendar | null>(null),
    subscribing = useSignal<Calendar | null>(null),
    address = useSignal<string | null>(null),
    copied = useSignal(false),
    exporting = useSignal<string | null>(null),
    name = useSignal(""),
    color = useSignal<CalendarColor>(DEFAULT_CALENDAR_COLOR),
    newName = useSignal(""),
    newColor = useSignal<CalendarColor>("blue");
  const busy = calendars.busy.value || exporting.value !== null;
  const pressed = usePressed(),
    spins = (name: string) => calendars.busy.value && pressed.busy(name, true);
  // Edit and subscribe open in place of the row, on open paper under a hairline.
  const panel = { gap: 10, paddingVertical: 12, borderTopWidth: 1, borderColor: colors.line };
  const target = removing.value;
  const hasFeed = (calendar: Calendar) =>
    calendars.feeds.value.some((feed) => feed.calendarId === calendar.id);
  return (
    <Sheet
      title="Calendars"
      close={close}
      closeDisabled={exporting.value !== null}
      error={target ? null : calendars.error.value}
      footer={
        <View style={[ui.row, { justifyContent: "flex-end" }]}>
          <Button
            label="Import a file"
            kind="quiet"
            disabled={exporting.value !== null}
            onPress={onImport}
          />
          <Button label="Done" onPress={close} />
        </View>
      }
    >
      {calendars.calendars.value.map((calendar) =>
        editing.value?.id === calendar.id ? (
          <View key={calendar.id} style={panel}>
            <Field
              label="Calendar name"
              value={name.value}
              maxLength={60}
              onChangeText={(text) => (name.value = text)}
            />
            <ColorChoice
              value={color.value}
              onChange={(next) => (color.value = next)}
              label="Calendar colour"
            />
            <View style={[ui.row, { justifyContent: "flex-end" }]}>
              <Button label="Cancel" kind="quiet" onPress={() => (editing.value = null)} />
              <Button
                label="Save"
                disabled={busy || !name.value.trim()}
                busy={spins("save")}
                onPress={() =>
                  void pressed.press("save", async () => {
                    if (await calendars.update(calendar, name.peek().trim(), color.peek()))
                      editing.value = null;
                  })
                }
              />
            </View>
          </View>
        ) : subscribing.value?.id === calendar.id ? (
          <View
            key={calendar.id}
            accessibilityLabel={`Subscribe to ${calendar.name}`}
            style={panel}
          >
            {address.value ? (
              <>
                <Text style={ui.body}>
                  Add this address in Apple Calendar, Google Calendar or Outlook as a subscribed
                  calendar. Anyone who has it can read this calendar's titles, times and places.
                  Copy it now; it is not shown again.
                </Text>
                <Text
                  selectable
                  accessibilityLabel="Subscription address"
                  style={[ui.body, { fontWeight: "600" }]}
                >
                  {address.value}
                </Text>
                <View style={ui.wrap}>
                  <Pill
                    label={copied.value ? "Copied" : "Copy address"}
                    tone="accent"
                    onPress={() => {
                      Clipboard.setStringAsync(address.peek() ?? "").then(
                        () => {
                          if (mounted.current) copied.value = true;
                        },
                        (caught: unknown) => {
                          if (mounted.current) calendars.error.value = errorMessage(caught);
                        },
                      );
                    }}
                  />
                  <Pill
                    label="Close"
                    onPress={() => {
                      subscribing.value = null;
                      address.value = null;
                    }}
                  />
                </View>
              </>
            ) : (
              <>
                <Text style={ui.body}>
                  {hasFeed(calendar)
                    ? "You already have a private address for this calendar. Replacing it stops the old one; apps using it must subscribe again."
                    : "Other calendar apps can show this calendar through a private address. Anyone who has the address can read its titles, times and places, without attendees."}
                </Text>
                <View style={ui.wrap}>
                  <Pill
                    label={hasFeed(calendar) ? "Replace address" : "Create address"}
                    tone="accent"
                    disabled={busy}
                    busy={spins("feed")}
                    onPress={() =>
                      void pressed.press("feed", async () => {
                        copied.value = false;
                        const url = await calendars.createFeed(calendar);
                        if (mounted.current) address.value = url;
                      })
                    }
                  />
                  {hasFeed(calendar) ? (
                    <Pill
                      label="Remove address"
                      tone="danger"
                      disabled={busy}
                      busy={spins("unfeed")}
                      onPress={() =>
                        void pressed.press("unfeed", async () => {
                          if ((await calendars.removeFeed(calendar)) && mounted.current)
                            subscribing.value = null;
                        })
                      }
                    />
                  ) : null}
                  <Pill label="Cancel" onPress={() => (subscribing.value = null)} />
                </View>
              </>
            )}
          </View>
        ) : (
          <View key={calendar.id} style={ui.row}>
            <Pressable
              accessibilityRole="checkbox"
              accessibilityLabel={`Show ${calendar.name}`}
              accessibilityState={{ checked: !calendar.hidden, disabled: busy }}
              disabled={busy}
              onPress={() => void calendars.setHidden(calendar, !calendar.hidden)}
              style={[ui.row, ui.grow, { minHeight: 44, opacity: busy ? 0.6 : 1 }]}
            >
              <View
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 6,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: 1.5,
                  borderColor: categoryColors[calendar.color],
                  backgroundColor: calendar.hidden ? "transparent" : categoryColors[calendar.color],
                }}
              >
                {calendar.hidden ? null : (
                  <Check size={14} color={colors.surface} strokeWidth={2.6} />
                )}
              </View>
              <Text style={[ui.body, ui.grow]} numberOfLines={1}>
                {calendar.name}
              </Text>
            </Pressable>
            <IconButton
              icon={Download}
              size={17}
              label={`Export ${calendar.name}`}
              disabled={busy}
              busy={exporting.value === calendar.id}
              onPress={async () => {
                exporting.value = calendar.id;
                try {
                  await exportCalendar(calendar, () => mounted.current);
                } finally {
                  if (mounted.current) exporting.value = null;
                }
              }}
            />
            <IconButton
              icon={LinkIcon}
              size={17}
              label={`Subscribe to ${calendar.name}`}
              onPress={() => {
                subscribing.value = calendar;
                address.value = null;
                editing.value = null;
                removing.value = null;
              }}
            />
            {calendars.canManage.value ? (
              <>
                <IconButton
                  icon={Pencil}
                  size={17}
                  label={`Rename ${calendar.name}`}
                  onPress={() => {
                    editing.value = calendar;
                    removing.value = null;
                    subscribing.value = null;
                    name.value = calendar.name;
                    color.value = calendar.color;
                  }}
                />
                {calendar.isDefault ? null : (
                  <IconButton
                    icon={Trash2}
                    size={17}
                    label={`Remove ${calendar.name}`}
                    onPress={() => {
                      removing.value = calendar;
                      editing.value = null;
                      subscribing.value = null;
                    }}
                  />
                )}
              </>
            ) : null}
          </View>
        ),
      )}
      <Text style={ui.muted}>Checked calendars show on your calendar.</Text>
      {calendars.canManage.value && calendars.calendars.value.length < MAX_CALENDARS ? (
        <View style={{ gap: 10 }}>
          <Field
            label="New calendar"
            placeholder="For example Work or Holidays"
            value={newName.value}
            maxLength={60}
            onChangeText={(text) => (newName.value = text)}
          />
          <ColorChoice
            value={newColor.value}
            onChange={(next) => (newColor.value = next)}
            label="New calendar colour"
          />
          <Button
            label="Add calendar"
            kind="quiet"
            disabled={busy || !newName.value.trim()}
            busy={spins("add")}
            onPress={() =>
              void pressed.press("add", async () => {
                if (await calendars.create(newName.peek().trim(), newColor.peek()))
                  newName.value = "";
              })
            }
          />
        </View>
      ) : null}
      {calendars.notice.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {calendars.notice.value}
        </Text>
      ) : null}
      {target ? (
        <ConfirmDialog
          title={`Remove ${target.name}?`}
          body={`Its events stay and move to ${calendars.calendars.value[0]?.name ?? "your main calendar"}.`}
          confirmLabel="Remove calendar"
          cancelLabel="Keep calendar"
          danger
          busy={calendars.busy.value}
          error={calendars.error.value}
          onCancel={() => (removing.value = null)}
          onConfirm={() =>
            void calendars.remove(target).then((ok) => {
              if (ok && mounted.current) removing.value = null;
            })
          }
        />
      ) : null}
    </Sheet>
  );
}
