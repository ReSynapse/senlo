import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { endpointHost } from "../../../../../src/core/automation-endpoint.ts";
import {
  describeFilterActions,
  describeFilterConditions,
} from "../../../../../src/core/mail-filters.ts";
import type { MailFiltersModel } from "../../../../../src/core/models/mail-filters.ts";
import { Button, Field, Sheet } from "../../components";
import { Pill } from "../../calm";
import { useTheme } from "../../styles";
import { Choices, ToggleRow } from "./controls";

const FROM_MATCH = [
  { value: "contains", label: "contains" },
  { value: "is", label: "is exactly" },
] as const;

/**
 * Adds an automation or changes one (web's automation editor). The model keeps
 * the editor's content; closing the sheet resets it like web's Cancel. An
 * endpoint is set up on the web; editing here keeps it as it is.
 */
export function FilterEditor({ model, close }: { model: MailFiltersModel; close: () => void }) {
  useSignals();
  const { colors, ui } = useTheme();
  const fields = model.fields,
    errors = model.errors.value,
    conflict = model.conflict.value,
    locked = model.busy.value || !model.canManage.value;
  async function submit() {
    // The saved filter and its notice are on the list behind this sheet.
    if (await model.save()) close();
  }
  return (
    <Sheet
      fullHeight
      title={model.editing.value ? "Edit automation" : "Add an automation"}
      close={() => {
        model.reset();
        close();
      }}
      closeDisabled={model.busy.value}
      // Field errors sit under their own fields; the top alert is for the form as a whole.
      error={model.error.value}
      footer={
        <Button
          label={model.editing.value ? "Save automation" : "Add automation"}
          busy={model.busy.value && !conflict}
          disabled={locked || Boolean(conflict)}
          onPress={() => void submit()}
        />
      }
    >
      <Field
        label="Name"
        value={fields.name.value}
        onChangeText={(text) => (fields.name.value = text)}
        placeholder="For example, Newsletters"
        maxLength={100}
        editable={!locked}
        error={errors.name}
      />
      <View style={{ gap: 12 }}>
        <Text accessibilityRole="header" style={[ui.body, { fontWeight: "600" }]}>
          When a new message
        </Text>
        <Choices
          label="From"
          options={FROM_MATCH}
          value={fields.fromMatch.value}
          onChange={(value) => (fields.fromMatch.value = value)}
          disabled={locked}
        />
        <Field
          label="Sender"
          value={fields.from.value}
          onChangeText={(text) => (fields.from.value = text)}
          placeholder={
            fields.fromMatch.value === "is"
              ? "news@example.com or example.com"
              : "A name, address or domain"
          }
          autoCapitalize="none"
          autoCorrect={false}
          editable={!locked}
        />
        <Field
          label="To or Cc contains"
          value={fields.recipientContains.value}
          onChangeText={(text) => (fields.recipientContains.value = text)}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!locked}
        />
        <Field
          label="Subject contains"
          value={fields.subjectContains.value}
          onChangeText={(text) => (fields.subjectContains.value = text)}
          editable={!locked}
        />
        <Field
          label="Body contains"
          value={fields.bodyContains.value}
          onChangeText={(text) => (fields.bodyContains.value = text)}
          editable={!locked}
        />
        <ToggleRow
          label="Has an attachment"
          value={fields.hasAttachment.value}
          onChange={(value) => (fields.hasAttachment.value = value)}
          disabled={locked}
        />
        {model.mailboxes.value.length > 1 ? (
          <Choices
            label="Arrives in"
            options={[
              { value: "", label: "Any mailbox" },
              ...model.mailboxes.value.map((row) => ({ value: row.id, label: row.address })),
            ]}
            value={fields.mailboxId.value}
            onChange={(value) => (fields.mailboxId.value = value)}
            disabled={locked}
          />
        ) : null}
        {errors.conditions ? <Text style={ui.fieldError}>{errors.conditions}</Text> : null}
      </View>
      <View style={{ gap: 12 }}>
        <Text accessibilityRole="header" style={[ui.body, { fontWeight: "600" }]}>
          Do this
        </Text>
        <Choices
          label="File under"
          options={[
            { value: "", label: "No category" },
            ...model.categories.value.map((row) => ({ value: row.id, label: row.name })),
          ]}
          value={fields.categoryId.value}
          onChange={(value) => (fields.categoryId.value = value)}
          disabled={locked}
        />
        <ToggleRow
          label="Star"
          value={fields.star.value}
          onChange={(value) => (fields.star.value = value)}
          disabled={locked}
        />
        <ToggleRow
          label="Mark as read"
          value={fields.markRead.value}
          onChange={(value) => (fields.markRead.value = value)}
          disabled={locked}
        />
        <ToggleRow
          label="Move to Trash"
          value={fields.trash.value}
          onChange={(value) => (fields.trash.value = value)}
          disabled={locked}
        />
        <Text style={ui.muted}>
          {fields.callEndpoint.value && fields.endpointUrl.value
            ? `Calls ${endpointHost(fields.endpointUrl.value)}. Change the endpoint on the web.`
            : "Calling an endpoint and forwarding are set up on the web and under Forwarding."}
        </Text>
        {errors.actions ? <Text style={ui.fieldError}>{errors.actions}</Text> : null}
      </View>
      {conflict ? (
        <View
          accessibilityRole="alert"
          accessibilityLabel="Automation changed elsewhere"
          // The shared alert look (ErrorMessage): one soft red box.
          style={{ gap: 10, padding: 14, borderRadius: 12, backgroundColor: colors.dangerSurface }}
        >
          <Text style={[ui.body, { color: colors.danger }]}>
            <Text style={{ fontWeight: "600" }}>
              {conflict.kind === "changed"
                ? "This automation was changed somewhere else."
                : "This automation was removed somewhere else."}
            </Text>{" "}
            Your edits are still here.
          </Text>
          {conflict.kind === "changed" ? (
            <Text style={[ui.muted, { color: colors.danger }]}>
              Saved now: {conflict.saved.name} · {conflict.saved.enabled ? "On" : "Off"} ·{" "}
              {describeFilterConditions(conflict.saved.conditions) || "No conditions"} →{" "}
              {describeFilterActions(conflict.saved.actions, model.categoryName.value) ||
                "No action"}
            </Text>
          ) : null}
          <View style={ui.wrap}>
            <Pill
              tone="accent"
              label={conflict.kind === "changed" ? "Keep my changes" : "Add it again"}
              busy={model.busy.value}
              onPress={() => void model.keepMine().then((ok) => ok && close())}
            />
            <Pill
              label={conflict.kind === "changed" ? "Use the saved version" : "Discard my edits"}
              disabled={model.busy.value}
              onPress={() => {
                const removed = conflict.kind === "removed";
                model.takeSaved();
                if (removed) close();
              }}
            />
          </View>
        </View>
      ) : null}
    </Sheet>
  );
}
