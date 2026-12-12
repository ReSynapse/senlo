import type { ReadonlySignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Check, Star } from "lucide-react-native";
import { Pressable, Text, View } from "react-native";
import type { Mail } from "../../../../../src/core/contracts/mail.ts";
import { rowPerson } from "../../../../../src/core/mail-stream.ts";
import type { MobileMailboxModel } from "../../../../../src/core/models/mobile-mailbox.ts";
import { Avatar } from "../../calm";
import { useTheme } from "../../styles";
import { dateLabel, rowPreview } from "./format";

/**
 * One conversation row: person (the first recipient on Sent and Drafts), date,
 * subject and a one-line preview, then a tag line only for a category, Sample
 * or star. Weight and a dot mark unread. Long-press selects; while selecting a
 * tap checks the row instead of opening it.
 */
export function MessageRow({
  message,
  model,
  checked,
  selecting,
  selectable,
  unreadThreads,
  toggle,
  open,
}: {
  message: Mail;
  model: MobileMailboxModel;
  checked: ReadonlySignal<ReadonlySet<string>>;
  selecting: ReadonlySignal<boolean>;
  selectable: boolean;
  unreadThreads: ReadonlySignal<ReadonlySet<string>>;
  toggle: (id: string, start?: boolean) => void;
  open: (message: Mail) => void;
}) {
  useSignals();
  const { ui, colors, categoryColors } = useTheme();
  const { mail, conversations } = model;
  const thread = conversations.descriptions.value.get(message.id);
  // A conversation row reads as unread while any loaded member is unread.
  const unread =
    message.unread ||
    Boolean(thread?.linked && message.folder !== "drafts" && unreadThreads.value.has(thread.id));
  const category = mail.categories.value.find((item) => item.id === message.categoryId);
  const isChecked = checked.value.has(message.id);
  const choosing = selectable && selecting.value;
  const person = rowPerson(message);
  const subject = message.subject || "(No subject)";
  const state = `${unread ? "Unread" : "Read"}${message.starred ? ", starred" : ""}`;
  return (
    <Pressable
      accessibilityRole={choosing ? "checkbox" : "button"}
      accessibilityLabel={`${choosing ? "Select" : "Read"} ${subject}, ${person.recipient ? "to" : "from"} ${person.label}`}
      accessibilityValue={{ text: state }}
      accessibilityState={choosing ? { checked: isChecked } : undefined}
      accessibilityActions={selectable && !choosing ? [{ name: "select", label: "Select" }] : []}
      onAccessibilityAction={() => toggle(message.id, true)}
      onPress={() => (choosing ? toggle(message.id) : open(message))}
      onLongPress={selectable ? () => toggle(message.id, true) : undefined}
      // Rounded rows on the canvas, no dividers; a press is fainter than a checked row.
      style={({ pressed }) => [
        {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 12,
          marginHorizontal: 8,
          paddingHorizontal: 12,
          paddingVertical: 14,
          borderRadius: 14,
        },
        pressed && { backgroundColor: colors.bubble },
        isChecked && { backgroundColor: colors.selection },
      ]}
    >
      {choosing ? (
        <View
          importantForAccessibility="no"
          style={{
            width: 36,
            height: 36,
            borderRadius: 18,
            alignItems: "center",
            justifyContent: "center",
            borderWidth: isChecked ? 0 : 1.5,
            borderColor: colors.muted,
            backgroundColor: isChecked ? colors.accent : "transparent",
          }}
        >
          {isChecked ? <Check size={18} color={colors.accentInk} strokeWidth={2.5} /> : null}
        </View>
      ) : person.address ? (
        <Avatar name={person.name} address={person.address} />
      ) : (
        <View
          importantForAccessibility="no"
          style={[ui.avatar, { borderWidth: 1, borderStyle: "dashed", borderColor: colors.muted }]}
        >
          <Text style={[ui.avatarText, { color: colors.muted }]}>?</Text>
        </View>
      )}
      <View style={[ui.grow, { gap: 3 }]}>
        <View style={ui.row}>
          <Text
            numberOfLines={1}
            style={[ui.body, ui.grow, { fontWeight: unread ? "700" : "500" }]}
          >
            {person.recipient ? <Text style={{ color: colors.muted }}>To </Text> : null}
            {person.label}
          </Text>
          <Text style={[ui.muted, { fontSize: 13 }, unread && { color: colors.ink }]}>
            {dateLabel(message.receivedAt)}
          </Text>
        </View>
        <View style={ui.row}>
          <Text
            numberOfLines={1}
            style={[
              ui.body,
              ui.grow,
              { fontSize: 15, lineHeight: 21 },
              unread && { fontWeight: "600" },
            ]}
          >
            {subject}
          </Text>
          {unread ? (
            <View
              importantForAccessibility="no"
              style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.accent }}
            />
          ) : null}
        </View>
        <Text numberOfLines={1} style={ui.muted}>
          {rowPreview(message)}
        </Text>
        {category || message.isDemo || message.starred ? (
          <View style={[ui.row, { gap: 10, marginTop: 2 }]}>
            {category ? (
              <View style={[ui.row, { gap: 5, flexShrink: 1 }]}>
                <View
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 4,
                    backgroundColor: categoryColors[category.color],
                  }}
                />
                <Text numberOfLines={1} style={[ui.muted, { fontSize: 12, lineHeight: 16 }]}>
                  {category.name}
                </Text>
              </View>
            ) : null}
            {message.isDemo ? (
              <Text style={[ui.muted, { fontSize: 12, lineHeight: 16 }]}>Sample</Text>
            ) : null}
            {message.starred ? (
              <Star size={12} color={colors.accent} fill={colors.accent} strokeWidth={1.8} />
            ) : null}
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}
