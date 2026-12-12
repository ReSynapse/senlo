import type { ReactNode } from "react";
import { useSignals } from "@preact/signals-react/runtime";
import { Check, Star } from "lucide-react-native";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { Category, CategorySuggestion } from "../../../../../src/core/contracts/mail.ts";
import { automationSummary } from "../../../../../src/core/models/category-automations.ts";
import type { MailModel } from "../../../../../src/core/models/mail.ts";
import type { MobileMailboxModel } from "../../../../../src/core/models/mobile-mailbox.ts";
import { Pill } from "../../calm";
import { Button, Sheet } from "../../components";
import { useTheme } from "../../styles";
import { FOLDER_ICONS, FOLDERS, titleCase } from "./format";

/** Web's goFolder: a folder (and category) choice clears Starred and the open message. */
export function goFolder(mail: MailModel, folder: string, category = "") {
  mail.folder.value = folder;
  mail.categoryId.value = category;
  mail.starredOnly.value = false;
  mail.selectedId.value = null;
}

/** The rail's folders as one sheet, with the Inbox unread count. */
export function FolderSheet({ model, close }: { model: MobileMailboxModel; close: () => void }) {
  useSignals();
  const { ui, colors } = useTheme();
  const { mail } = model;
  // Before a workspace's first read starts, opening it resets the folder to Inbox.
  const opening = mail.status.value === "idle";
  const unread = mail.inboxUnread.value;
  return (
    <Sheet title="Folders" close={close}>
      <View accessibilityRole="menu">
        {FOLDERS.map((folder) => {
          const Icon = FOLDER_ICONS[folder],
            active = mail.folder.value === folder && !mail.categoryId.value,
            count = folder === "inbox" && unread ? unread : 0;
          return (
            <Pressable
              key={folder}
              accessibilityRole="button"
              accessibilityLabel={`${titleCase(folder)}${count ? `, ${count} unread` : ""}`}
              accessibilityState={{ selected: active, disabled: opening }}
              disabled={opening}
              onPress={() => {
                goFolder(mail, folder);
                close();
              }}
              style={({ pressed }) => [
                ui.row,
                { minHeight: 48, paddingHorizontal: 12, borderRadius: 14, gap: 14 },
                (active || pressed) && { backgroundColor: colors.selection },
              ]}
            >
              <Icon size={19} color={active ? colors.accent : colors.ink} strokeWidth={1.8} />
              <Text style={[ui.body, ui.grow, active && { fontWeight: "600" }]}>
                {titleCase(folder)}
              </Text>
              {count ? (
                <Text style={[ui.muted, { fontWeight: "600", color: colors.accent }]}>{count}</Text>
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </Sheet>
  );
}

/** A filter pill that can carry a category dot, solid or dashed (suggested). */
function FilterPill({
  label,
  hint,
  selected,
  dot,
  dashed,
  disabled,
  accessibilityLabel,
  onPress,
  children,
}: {
  label: string;
  hint?: string;
  selected?: boolean;
  dot?: string;
  dashed?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  onPress: () => void;
  children?: ReactNode;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected: Boolean(selected), disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 7,
        minHeight: 44,
        maxWidth: 220,
        paddingHorizontal: 14,
        borderRadius: 999,
        borderWidth: 1,
        borderStyle: dashed ? "dashed" : "solid",
        borderColor: selected ? colors.accent : colors.line,
        backgroundColor: selected || pressed ? colors.selection : colors.surface,
        opacity: disabled ? 0.5 : 1,
      })}
    >
      {children}
      {dot ? (
        <View
          style={
            dashed
              ? { width: 9, height: 9, borderRadius: 5, borderWidth: 1.5, borderColor: dot }
              : { width: 8, height: 8, borderRadius: 4, backgroundColor: dot }
          }
        />
      ) : null}
      <Text
        numberOfLines={1}
        style={{ color: colors.ink, fontSize: 14, fontWeight: "500", flexShrink: 1 }}
      >
        {label}
      </Text>
      {hint ? <Text style={{ color: colors.muted, fontSize: 12 }}>{hint}</Text> : null}
    </Pressable>
  );
}

/**
 * The list's filters: Starred narrows the folder; a category opens its view
 * in the inbox; a suggestion opens its review.
 */
export function FilterRow({
  model,
  review,
}: {
  model: MobileMailboxModel;
  review: (suggestion: CategorySuggestion) => void;
}) {
  useSignals();
  const { ui, colors, categoryColors } = useTheme();
  const { mail, categorySuggestions } = model;
  const disabled = mail.status.value === "idle";
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      accessibilityLabel="Filters and categories"
      contentContainerStyle={[ui.row, { gap: 8 }]}
    >
      <FilterPill
        label="Starred"
        accessibilityLabel="Starred only"
        selected={mail.starredOnly.value}
        disabled={disabled}
        onPress={() => {
          mail.starredOnly.value = !mail.starredOnly.peek();
          mail.selectedId.value = null;
        }}
      >
        <Star
          size={15}
          color={mail.starredOnly.value ? colors.accent : colors.ink}
          fill={mail.starredOnly.value ? colors.accent : "none"}
          strokeWidth={1.8}
        />
      </FilterPill>
      {mail.categories.value.map((cat) => {
        const active = mail.categoryId.value === cat.id;
        return (
          <FilterPill
            key={cat.id}
            label={cat.name}
            dot={categoryColors[cat.color]}
            selected={active}
            disabled={disabled}
            onPress={() =>
              active ? goFolder(mail, mail.folder.peek()) : goFolder(mail, "inbox", cat.id)
            }
          />
        );
      })}
      {categorySuggestions.suggestions.value.map((suggestion) => (
        <FilterPill
          key={suggestion.key}
          label={suggestion.name}
          hint="Suggested"
          accessibilityLabel={`Suggested category ${suggestion.name}`}
          dot={categoryColors[suggestion.color]}
          dashed
          onPress={() => review(suggestion)}
        />
      ))}
    </ScrollView>
  );
}

/** Web's suggested category in the rail opens its review: add it or not now. */
export function SuggestionSheet({
  model,
  suggestion,
  close,
}: {
  model: MobileMailboxModel;
  suggestion: CategorySuggestion;
  close: () => void;
}) {
  useSignals();
  const { ui } = useTheme();
  const { categorySuggestions: suggestions, mail } = model;
  const act = async (accept: boolean) => {
    const ok = accept
      ? await suggestions.accept(suggestion.key)
      : await suggestions.dismiss(suggestion.key);
    if (ok) close();
  };
  return (
    <Sheet
      title={`Add ${suggestion.name}?`}
      close={close}
      closeDisabled={suggestions.busy.value}
      error={suggestions.error.value}
    >
      <Text style={ui.body}>
        {suggestion.count} recent {suggestion.count === 1 ? "message looks" : "messages look"} like
        this. {suggestion.description}
      </Text>
      <View style={ui.wrap}>
        <Button
          label="Add category"
          disabled={suggestions.busy.value || mail.busy.value}
          onPress={() => void act(true)}
        />
        <Button
          label="Not now"
          kind="quiet"
          disabled={suggestions.busy.value}
          onPress={() => void act(false)}
        />
      </View>
    </Sheet>
  );
}

/** The category's forwarding (ADR 0103), for owners and admins; members see nothing. */
export function AutomationPill({
  model,
  cat,
  open,
}: {
  model: MobileMailboxModel;
  cat: Category;
  open: () => void;
}) {
  useSignals();
  if (!model.categoryAutomations.canManage.value) return null;
  const rules = model.categoryAutomations.byCategory.value.get(cat.id) ?? [];
  const summary = automationSummary(rules);
  return (
    <Pill
      label={summary || "Automate"}
      accessibilityLabel={summary ? `Automations: ${summary}` : `Automate ${cat.name}`}
      selected={Boolean(summary)}
      onPress={open}
    />
  );
}

export function AutomationSheet({
  model,
  cat,
  close,
  openForwarding,
}: {
  model: MobileMailboxModel;
  cat: Category;
  close: () => void;
  openForwarding: () => void;
}) {
  useSignals();
  const { ui, colors } = useTheme();
  const { mail, categoryAutomations: automations } = model;
  const rules = automations.byCategory.value.get(cat.id) ?? [];
  return (
    <Sheet title={`Automate ${cat.name}`} close={close} error={mail.error.value}>
      {mail.classificationAvailable.value ? null : (
        <Text style={ui.muted}>Starts once automatic sorting is on.</Text>
      )}
      {automations.canManage.value ? (
        <View style={{ gap: 8 }}>
          <Text style={ui.label}>Forwarding</Text>
          {rules.length ? (
            rules.map((rule) => (
              <View key={rule.id} style={ui.row}>
                {rule.enabled ? <Check size={15} color={colors.accent} strokeWidth={2} /> : null}
                <Text style={[ui.muted, ui.grow]} numberOfLines={2}>
                  {rule.name} · {rule.enabled ? `to ${rule.to}` : "paused"}
                </Text>
              </View>
            ))
          ) : (
            <Text style={ui.muted}>Add a forwarding rule with {cat.name} as its category.</Text>
          )}
          <Pill label="Manage automations" onPress={openForwarding} />
        </View>
      ) : null}
    </Sheet>
  );
}
