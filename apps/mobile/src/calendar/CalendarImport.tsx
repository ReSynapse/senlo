import { useEffect, useRef } from "react";
import { useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { FileUp } from "lucide-react-native";
import { ApiError, errorMessage } from "../../../../src/core/api/client.ts";
import {
  IMPORT_NOTE_LABELS,
  IMPORT_SKIP_LABELS,
  MAX_IMPORT_CHARACTERS,
} from "../../../../src/core/calendar-transfer.ts";
import type { CalendarImportResult } from "../../../../src/core/contracts/calendars.ts";
import { nativeFilesPort } from "../native-files";
import { Button, Sheet } from "../components";
import { Pill } from "../calm";
import { useTheme } from "../styles";
import { Toggle } from "./controls";
import { calendars } from "./services";

const TOO_LARGE = "This file is larger than 2 MB. Export a shorter period and try again.";
const day = (instant: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(instant));
const events = (count: number) => (count === 1 ? "1 event" : `${count} events`);
const label = (map: Record<string, string>, key: string) => map[key] ?? "left out";

/** Imports an `.ics` file into one calendar after a review of what it holds, as
 * web's CalendarImport (ADR 0238). Nothing is stored until the person confirms. */
export function CalendarImport({
  zone,
  close,
  imported,
}: {
  /** The calendar's time zone, for times the file gives without one. */
  zone: string;
  close: () => void;
  imported: () => void;
}) {
  useSignals();
  const { categoryColors, ui } = useTheme();
  useEffect(() => calendars.dismiss(), []);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const target = useSignal(calendars.calendars.peek()[0]?.id ?? "default"),
    keepReminders = useSignal(false),
    text = useSignal<string | null>(null),
    fileName = useSignal(""),
    picking = useSignal(false),
    problem = useSignal<string | null>(null),
    review = useSignal<CalendarImportResult | null>(null),
    done = useSignal<CalendarImportResult | null>(null);
  const chosen = () =>
    calendars.calendars.peek().find((item) => item.id === target.peek()) ??
    calendars.calendars.peek()[0]!;
  const reset = () => {
    review.value = null;
    done.value = null;
    problem.value = null;
  };
  const pick = async () => {
    reset();
    picking.value = true;
    try {
      const file = await nativeFilesPort.pick(() => mounted.current);
      if (!file || !mounted.current) {
        await file?.dispose();
        return;
      }
      try {
        text.value = null;
        fileName.value = file.filename;
        if (file.size > MAX_IMPORT_CHARACTERS) {
          problem.value = TOO_LARGE;
          return;
        }
        const content = new TextDecoder().decode(await file.read());
        if (mounted.current) text.value = content;
      } finally {
        await file.dispose();
      }
    } catch (caught) {
      if (!mounted.current) return;
      text.value = null;
      problem.value =
        caught instanceof ApiError && caught.code === "attachment_too_large"
          ? TOO_LARGE
          : errorMessage(caught);
    } finally {
      if (mounted.current) picking.value = false;
    }
  };
  const send = async (reviewOnly: boolean) => {
    const ics = text.peek();
    if (!ics) {
      problem.value = "Choose a calendar file first.";
      return null;
    }
    return calendars.importFile(chosen(), {
      ics,
      zone,
      keepReminders: keepReminders.peek(),
      review: reviewOnly,
    });
  };
  const submit = async () => {
    problem.value = null;
    if (review.peek()) {
      const result = await send(false);
      if (result && mounted.current) {
        review.value = null;
        done.value = result;
        imported();
      }
    } else {
      const result = await send(true);
      if (mounted.current) review.value = result;
    }
  };
  const busy = calendars.busy.value || picking.value,
    reviewed = review.value,
    finished = done.value;
  return (
    <Sheet
      title="Import a calendar file"
      close={close}
      closeDisabled={calendars.busy.value}
      error={problem.value ?? calendars.error.value}
      footer={
        finished ? (
          <View style={[ui.row, { justifyContent: "flex-end" }]}>
            <Button label="Done" onPress={close} />
          </View>
        ) : (
          <View style={[ui.row, { justifyContent: "flex-end", flexWrap: "wrap" }]}>
            <Button label="Cancel" kind="quiet" disabled={calendars.busy.value} onPress={close} />
            <Button
              label={reviewed ? `Import ${events(reviewed.imported)}` : "Review file"}
              disabled={busy || (reviewed !== null && reviewed.imported === 0)}
              busy={calendars.busy.value}
              onPress={() => void submit()}
            />
          </View>
        )
      }
    >
      <View style={{ gap: 6 }}>
        <Text style={ui.label}>Calendar file (.ics)</Text>
        <Pill
          icon={FileUp}
          label={fileName.value ? "Choose another file" : "Choose a file"}
          disabled={busy}
          busy={picking.value}
          onPress={() => void pick()}
        />
        {fileName.value ? (
          <Text style={ui.muted} numberOfLines={1}>
            {fileName.value}
          </Text>
        ) : null}
      </View>
      {calendars.calendars.value.length > 1 ? (
        <View accessibilityRole="radiogroup" accessibilityLabel="Add to">
          <Text style={ui.label}>Add to</Text>
          <View style={ui.wrap}>
            {calendars.calendars.value.map((item) => (
              <Pill
                key={item.id}
                label={item.name}
                dotColor={categoryColors[item.color]}
                selected={target.value === item.id}
                onPress={() => {
                  reset();
                  target.value = item.id;
                }}
              />
            ))}
          </View>
        </View>
      ) : null}
      <Toggle
        label="Keep reminders from the file"
        value={keepReminders.value}
        onChange={(value) => {
          reset();
          keepReminders.value = value;
        }}
      />
      <Text style={ui.muted}>
        Events already imported are skipped. Nobody is invited or notified, and attendees are kept
        as text.
      </Text>
      {reviewed ? (
        <View accessibilityLiveRegion="polite" style={{ gap: 6 }}>
          <Text style={ui.body}>
            <Text style={{ fontWeight: "600" }}>{events(reviewed.events)}</Text>
            {reviewed.first && reviewed.last
              ? ` from ${day(reviewed.first)} to ${day(reviewed.last)}`
              : ""}
            . {events(reviewed.imported)} will be added
            {reviewed.duplicates ? `; ${events(reviewed.duplicates)} already in your calendar` : ""}
            .
          </Text>
          {reviewed.skipped.map((entry) => (
            <Text key={entry.reason} style={ui.muted}>
              {entry.count} {label(IMPORT_SKIP_LABELS, entry.reason)}
            </Text>
          ))}
          {reviewed.notes.map((entry) => (
            <Text key={entry.note} style={ui.muted}>
              {entry.count} {label(IMPORT_NOTE_LABELS, entry.note)}
            </Text>
          ))}
        </View>
      ) : null}
      {finished ? (
        <Text accessibilityLiveRegion="polite" style={ui.body}>
          {events(finished.imported)} added to {chosen().name}
          {finished.duplicates ? `; ${events(finished.duplicates)} were already there` : ""}.
        </Text>
      ) : null}
    </Sheet>
  );
}
