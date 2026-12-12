import { useSignal, type ReadonlySignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { ListChecks, Mail as MailIcon, MailOpen, Tag, Trash2, X } from "lucide-react-native";
import { Pressable, Text, View } from "react-native";
import type { Mail } from "../../../../../src/core/contracts/mail.ts";
import type { MailModel } from "../../../../../src/core/models/mail.ts";
import type { MobileMailboxModel } from "../../../../../src/core/models/mobile-mailbox.ts";
import { IconButton, Pill } from "../../calm";
import { Sheet } from "../../components";
import { useTheme } from "../../styles";
import { usePressed } from "../../pressed";

/**
 * Replaces the list heading while selecting, with the actions web's bulk bar
 * offers in this folder. Each action covers every loaded message of each
 * checked conversation, like opening it would.
 */
export function BulkBar({
  model,
  rows,
  selectAll,
  clear,
}: {
  model: MobileMailboxModel;
  rows: ReadonlySignal<Mail[]>;
  selectAll: () => void;
  clear: () => void;
}) {
  useSignals();
  const { ui } = useTheme();
  const { mail, conversations } = model;
  const choosingCategory = useSignal(false);
  const folder = mail.folder.value,
    count = rows.value.length,
    all = conversations.summaries.value.length,
    allChecked = count > 0 && count === all,
    busy = mail.busy.value || count === 0,
    anyUnread = rows.value.some((row) => row.unread);
  const targets = () => {
    const threads = new Set<string>(),
      ids = new Set<string>(),
      known = conversations.descriptions.peek();
    for (const row of rows.peek()) {
      const thread = known.get(row.id);
      ids.add(row.id);
      if (thread?.linked && row.folder !== "drafts") threads.add(thread.id);
    }
    for (const m of mail.filtered.peek()) if (threads.has(known.get(m.id)?.id ?? "")) ids.add(m.id);
    return [...ids];
  };
  async function apply(body: Parameters<MailModel["patch"]>[1]) {
    if ((await mail.bulkPatch(targets(), body)) !== null) clear();
  }
  // Each message carries its own classification revision, so they are confirmed one
  // by one; the first refusal stops and keeps the rest selected.
  async function notSpam() {
    const ids = new Set(targets());
    for (const message of mail.filtered.peek())
      if (ids.has(message.id) && message.folder === "spam")
        if (!(await mail.setSpam(message, "not_spam"))) return;
    clear();
  }
  const pressed = usePressed();
  const working = mail.busy.value;
  // One row like web's phone bar: clear, the count, then icon actions with names.
  return (
    <View
      accessibilityRole="toolbar"
      accessibilityLabel="Selected conversations"
      style={[ui.row, { gap: 0 }]}
    >
      <IconButton icon={X} label="Clear selection" onPress={clear} />
      <Text
        accessibilityLiveRegion="polite"
        style={[ui.heading, ui.grow, { marginLeft: 4 }]}
        numberOfLines={1}
      >
        {count ? `${count} selected` : "Select conversations"}
      </Text>
      <IconButton
        icon={ListChecks}
        label={allChecked ? "Clear selection" : "Select all loaded"}
        active={allChecked}
        onPress={allChecked ? clear : selectAll}
      />
      {folder === "spam" ? (
        <Pill
          label="Not spam"
          disabled={busy}
          busy={pressed.busy("spam", working)}
          onPress={() => void pressed.press("spam", () => notSpam())}
        />
      ) : null}
      {folder !== "trash" ? (
        <IconButton
          icon={Trash2}
          label="Move to trash"
          disabled={busy}
          busy={pressed.busy("trash", working)}
          onPress={() => void pressed.press("trash", () => apply({ folder: "trash" }))}
        />
      ) : null}
      <IconButton
        icon={anyUnread ? MailOpen : MailIcon}
        label={anyUnread ? "Mark read" : "Mark unread"}
        disabled={busy}
        busy={pressed.busy("read", working)}
        onPress={() => void pressed.press("read", () => apply({ unread: !anyUnread }))}
      />
      {count > 0 && folder !== "spam" && mail.categories.value.length ? (
        <IconButton
          icon={Tag}
          label="Set category"
          disabled={mail.busy.value && !pressed.busy("category", working)}
          busy={pressed.busy("category", working)}
          onPress={() => (choosingCategory.value = true)}
        />
      ) : null}
      {choosingCategory.value ? (
        <CategoryChoice
          mail={mail}
          close={() => (choosingCategory.value = false)}
          choose={(categoryId) => {
            choosingCategory.value = false;
            void pressed.press("category", () => apply({ categoryId }));
          }}
        />
      ) : null}
    </View>
  );
}

function CategoryChoice({
  mail,
  close,
  choose,
}: {
  mail: MailModel;
  close: () => void;
  choose: (categoryId: string | null) => void;
}) {
  useSignals();
  const { ui, colors, categoryColors } = useTheme();
  const option = (key: string, label: string, dot: string | null, value: string | null) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={mail.busy.value}
      onPress={() => choose(value)}
      style={({ pressed }) => [
        ui.row,
        { minHeight: 48, paddingHorizontal: 4, borderRadius: 12 },
        pressed && { backgroundColor: colors.selection },
      ]}
    >
      {dot ? (
        <View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: dot }} />
      ) : (
        <Tag size={14} color={colors.muted} strokeWidth={1.8} />
      )}
      <Text style={[ui.body, ui.grow]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
  return (
    <Sheet title="Set category" close={close}>
      <View>
        {mail.categories.value.map((cat) =>
          option(cat.id, cat.name, categoryColors[cat.color], cat.id),
        )}
        <View style={{ height: 1, backgroundColor: colors.line, marginVertical: 6 }} />
        {option("none", "No category", null, null)}
      </View>
    </Sheet>
  );
}
