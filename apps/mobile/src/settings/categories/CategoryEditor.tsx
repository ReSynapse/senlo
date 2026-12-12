import { useModel } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Pressable, Text, View } from "react-native";
import {
  categoryInput,
  categoryView,
  type Category,
  type CategoryView,
} from "../../../../../src/core/contracts/mail.ts";
import { createForm } from "../../../../../src/core/models/form.ts";
import type { MailModel } from "../../../../../src/core/models/mail.ts";
import { Button, Field, Sheet } from "../../components";
import { Pill } from "../../calm";
import { useTheme } from "../../styles";

const COLORS = ["sage", "blue", "amber", "rose", "violet"] as const;
const VIEWS: { value: CategoryView; label: string; hint: string }[] = [
  { value: "chat", label: "Chat", hint: "Bubbles in one thread. Best for people." },
  {
    value: "page",
    label: "Page",
    hint: "The sender’s own design, full width. Best for newsletters and receipts.",
  },
];
const schema = categoryInput.extend({ view: categoryView }).required();

/** Add or edit one category: name, description, colour and reader view (web's form). */
export function CategoryEditor({
  mail,
  category,
  close,
  saved,
}: {
  mail: MailModel;
  category: Category | null;
  close: () => void;
  saved: (message: string) => void;
}) {
  useSignals();
  const { colors, categoryColors, ui } = useTheme();
  const form = useModel(() =>
    createForm(
      schema,
      {
        name: category?.name ?? "",
        description: category?.description ?? "",
        color: category?.color ?? "sage",
        view: category?.view ?? "chat",
      },
      async (body) => {
        const ok = category
          ? await mail.editCategory(category.id, body)
          : await mail.addCategory(body);
        if (ok) saved(category ? "Category updated." : `Added ${body.name}.`);
        return ok;
      },
    ),
  );
  const locked = form.submitting.value || mail.busy.value;
  return (
    <Sheet
      title={category ? "Edit category" : "New category"}
      close={close}
      closeDisabled={form.submitting.value}
      error={form.error.value || mail.error.value}
      footer={
        <Button
          label={category ? "Save changes" : "Add category"}
          busy={form.submitting.value}
          disabled={locked}
          onPress={() => void form.submit()}
        />
      }
    >
      <Field
        label="Category name"
        placeholder="For example, Clients"
        editable={!form.submitting.value}
        value={form.fields.name.value}
        onChangeText={(text) => (form.fields.name.value = text)}
        error={form.errors.value.name}
        maxLength={40}
      />
      <Field
        label="What belongs here?"
        placeholder="Conversations with clients about active projects and proposals."
        editable={!form.submitting.value}
        value={form.fields.description.value}
        onChangeText={(text) => (form.fields.description.value = text)}
        error={form.errors.value.description}
        maxLength={500}
        multiline
      />
      <Text style={ui.muted}>Used to sort new mail.</Text>
      <View>
        <Text style={ui.label}>Color</Text>
        <View accessibilityRole="radiogroup" style={ui.wrap}>
          {COLORS.map((color) => (
            <Pill
              key={color}
              label={color.charAt(0).toUpperCase() + color.slice(1)}
              dotColor={categoryColors[color]}
              disabled={form.submitting.value}
              selected={color === form.fields.color.value}
              onPress={() => (form.fields.color.value = color)}
            />
          ))}
        </View>
      </View>
      <View accessibilityRole="radiogroup" accessibilityLabel="Open messages as" style={{ gap: 8 }}>
        <Text style={ui.label}>Open messages as</Text>
        {VIEWS.map((option) => {
          const checked = form.fields.view.value === option.value;
          return (
            <Pressable
              key={option.value}
              accessibilityRole="radio"
              accessibilityLabel={`${option.label}. ${option.hint}`}
              accessibilityState={{ checked, disabled: form.submitting.value }}
              disabled={form.submitting.value}
              onPress={() => (form.fields.view.value = option.value)}
              // Plain radio rows: no card inside the sheet.
              style={({ pressed }) => [
                {
                  flexDirection: "row",
                  gap: 12,
                  alignItems: "flex-start",
                  paddingVertical: 10,
                  paddingHorizontal: 8,
                  borderRadius: 12,
                },
                pressed && { backgroundColor: colors.selection },
              ]}
            >
              <View
                style={{
                  width: 20,
                  height: 20,
                  marginTop: 2,
                  borderRadius: 10,
                  borderWidth: 2,
                  borderColor: checked ? colors.accent : colors.muted,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {checked ? (
                  <View
                    style={{
                      width: 10,
                      height: 10,
                      borderRadius: 5,
                      backgroundColor: colors.accent,
                    }}
                  />
                ) : null}
              </View>
              <View style={[ui.grow, { gap: 2 }]}>
                <Text style={[ui.body, { fontWeight: "600" }]}>{option.label}</Text>
                <Text style={ui.muted}>{option.hint}</Text>
              </View>
            </Pressable>
          );
        })}
      </View>
    </Sheet>
  );
}
