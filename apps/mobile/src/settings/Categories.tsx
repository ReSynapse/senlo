import { useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { Inbox, PenLine, Plus, Trash2 } from "lucide-react-native";
import type { Category } from "../../../../src/core/contracts/mail.ts";
import type { MobileMailboxModel } from "../../../../src/core/models/mobile-mailbox.ts";
import { ErrorMessage, Loading, Sheet } from "../components";
import { ConfirmDialog, IconButton, Pill } from "../calm";
import { useTheme } from "../styles";
import { MailForwardingSheet } from "../screens/MailForwarding";
import { CategoryAutomationMenu } from "./categories/AutomationMenu";
import { CategoryDot } from "./categories/CategoryDot";
import { CategoryEditor } from "./categories/CategoryEditor";
import { CategorySuggestions } from "./categories/Suggestions";
import { WorkspaceAi } from "./workspace/WorkspaceAi";

/** Categories as a settings page (web's Categories view, ADRs 0189, 0219, 0221). */
export function CategoriesSheet({
  model,
  close,
}: {
  model: MobileMailboxModel;
  close: () => void;
}) {
  return (
    <Sheet title="Categories" fullHeight close={close}>
      <Categories model={model} />
    </Sheet>
  );
}

function Categories({ model }: { model: MobileMailboxModel }) {
  useSignals();
  const { ui, colors } = useTheme();
  const { mail, categorySuggestions: suggestions, categoryAutomations: automations } = model;
  const editing = useSignal<Category | "new" | null>(null),
    removing = useSignal<Category | null>(null),
    forwarding = useSignal(false),
    status = useSignal("");
  const busy = mail.busy.value,
    categories = mail.categories.value,
    overlay = Boolean(editing.value || removing.value || forwarding.value);
  function open(next: Category | "new") {
    mail.error.value = null;
    editing.value = next;
  }
  function viewMail(category: Category) {
    mail.folder.value = "inbox";
    mail.starredOnly.value = false;
    mail.categoryId.value = category.id;
    mail.selectedId.value = null;
    model.section.value = "mail";
  }
  const notice = status.value || suggestions.notice.value;
  return (
    <View style={{ gap: 16 }}>
      <Text style={ui.muted}>
        Incoming mail is organized automatically using your category descriptions. A category can
        also run an automation, like forwarding every invoice to your accountant.
      </Text>
      <WorkspaceAi />
      <Pill
        label="New category"
        icon={Plus}
        tone="accent"
        disabled={busy}
        onPress={() => open("new")}
      />
      {notice ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {notice}
        </Text>
      ) : null}
      <ErrorMessage message={suggestions.error.value} />
      {overlay ? null : <ErrorMessage message={mail.error.value} />}
      <CategorySuggestions
        suggestions={suggestions}
        mail={mail}
        acted={() => (status.value = "")}
      />
      {mail.status.value === "loading" && !categories.length ? (
        <Loading label="Loading categories" />
      ) : !categories.length ? (
        <Text style={ui.muted}>No categories yet. Add one and describe what belongs there.</Text>
      ) : (
        <View accessibilityLabel="Email categories">
          {categories.map((category, index) => (
            // Hairline rows, not a card per category inside the sheet.
            <View
              key={category.id}
              style={[
                { gap: 8, paddingVertical: 14 },
                index > 0 && { borderTopWidth: 1, borderColor: colors.line },
              ]}
            >
              <View style={ui.row}>
                <CategoryDot color={category.color} />
                <Text style={[ui.heading, ui.grow]}>{category.name}</Text>
                <IconButton
                  icon={PenLine}
                  size={18}
                  label={`Edit category ${category.name}`}
                  disabled={busy}
                  onPress={() => open(category)}
                />
                <IconButton
                  icon={Trash2}
                  size={18}
                  label={`Delete category ${category.name}`}
                  disabled={busy}
                  onPress={() => {
                    mail.error.value = null;
                    removing.value = category;
                  }}
                />
              </View>
              {category.description ? <Text style={ui.muted}>{category.description}</Text> : null}
              <Text style={ui.muted}>
                {category.view === "page" ? "Opens as page" : "Opens as chat"}
              </Text>
              <View style={ui.wrap}>
                <CategoryAutomationMenu
                  category={category}
                  mail={mail}
                  automations={automations}
                  onForward={() => (forwarding.value = true)}
                />
                <Pill
                  label="View mail"
                  icon={Inbox}
                  accessibilityLabel={`View ${category.name} mail`}
                  onPress={() => viewMail(category)}
                />
              </View>
            </View>
          ))}
        </View>
      )}
      {editing.value ? (
        <CategoryEditor
          key={editing.value === "new" ? "new" : editing.value.id}
          mail={mail}
          category={editing.value === "new" ? null : editing.value}
          close={() => (editing.value = null)}
          saved={(message) => {
            status.value = message;
            editing.value = null;
          }}
        />
      ) : null}
      {removing.value ? (
        <ConfirmDialog
          title={`Remove category ${removing.value.name}?`}
          body="Your messages stay in their folders and become uncategorized. This removes the category and its description."
          confirmLabel="Remove category"
          cancelLabel="Keep category"
          danger
          busy={busy}
          error={mail.error.value}
          onCancel={() => (removing.value = null)}
          onConfirm={() => {
            const category = removing.peek();
            if (!category) return;
            void mail.removeCategory(category.id).then((ok) => {
              if (!ok) return;
              status.value = "Category removed. Your messages are kept.";
              if (removing.peek() === category) removing.value = null;
            });
          }}
        />
      ) : null}
      {forwarding.value ? (
        <MailForwardingSheet
          close={() => {
            forwarding.value = false;
            void automations.reload();
          }}
          openMail={(id) => {
            forwarding.value = false;
            model.section.value = "mail";
            void mail.openById(id);
          }}
        />
      ) : null}
    </View>
  );
}
