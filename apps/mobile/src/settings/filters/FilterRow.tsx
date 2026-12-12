import { useSignals } from "@preact/signals-react/runtime";
import { Switch, Text, View } from "react-native";
import { ArrowDown, ArrowUp, PenLine, Trash2 } from "lucide-react-native";
import {
  hasFilterAction,
  type MailFilter,
} from "../../../../../src/core/contracts/mail-filters.ts";
import type { ForwardRule } from "../../../../../src/core/contracts/mail-forwarding.ts";
import {
  describeAutomationCall,
  describeFilterActions,
  describeFilterConditions,
} from "../../../../../src/core/mail-filters.ts";
import type { MailFiltersModel } from "../../../../../src/core/models/mail-filters.ts";
import { IconButton, Pill } from "../../calm";
import { useTheme } from "../../styles";

/** One saved automation: what it matches, what it does, its last endpoint
 * call and, for managers, its controls. */
export function FilterRow({
  model,
  filter,
  index,
  edit,
  remove,
}: {
  model: MailFiltersModel;
  filter: MailFilter;
  index: number;
  edit: () => void;
  remove: () => void;
}) {
  useSignals();
  const { colors, ui } = useTheme();
  const locked = model.busy.value || !model.canManage.value,
    box = filter.mailboxId
      ? model.mailboxes.value.find((row) => row.id === filter.mailboxId)?.address
      : null;
  return (
    <View
      style={{
        paddingVertical: 12,
        gap: 4,
        borderTopWidth: index === 0 ? 0 : 1,
        borderColor: colors.line,
      }}
    >
      <View style={ui.row}>
        <Text style={[ui.body, ui.grow, { fontWeight: "600" }]}>{filter.name}</Text>
        {model.canManage.value ? (
          <>
            <Text style={ui.muted}>{filter.enabled ? "On" : "Off"}</Text>
            <Switch
              accessibilityLabel={`Turn ${filter.name} ${filter.enabled ? "off" : "on"}`}
              value={filter.enabled}
              disabled={locked}
              onValueChange={(enabled) => void model.setEnabled(filter, enabled)}
              trackColor={{ true: colors.accent, false: colors.line }}
            />
          </>
        ) : !filter.enabled ? (
          <Text style={ui.muted}>Off</Text>
        ) : null}
      </View>
      <Text style={ui.muted}>
        {describeFilterConditions(filter.conditions)}
        {box ? ` · In ${box}` : ""}
      </Text>
      <Text style={[ui.body, { fontSize: 15 }]}>
        {hasFilterAction(filter.actions)
          ? describeFilterActions(filter.actions, model.categoryName.value)
          : "Nothing to do. Edit it to choose an action."}
      </Text>
      {filter.calls[0] ? (
        <View style={[ui.row, { flexWrap: "wrap" }]}>
          <Text style={[ui.muted, ui.grow]}>
            Last call: {describeAutomationCall(filter.calls[0])}
          </Text>
          {filter.calls[0].state === "failed" && model.canManage.value ? (
            <Pill
              label="Retry"
              accessibilityLabel={`Retry the last call of ${filter.name}`}
              disabled={locked}
              onPress={() => void model.retryCall(filter, filter.calls[0]!)}
            />
          ) : null}
        </View>
      ) : null}
      {model.canManage.value ? (
        <View style={[ui.row, { gap: 0, marginLeft: -10 }]}>
          <IconButton
            icon={ArrowUp}
            label={`Move ${filter.name} up`}
            size={18}
            disabled={locked || index === 0}
            onPress={() => void model.move(filter, -1)}
          />
          <IconButton
            icon={ArrowDown}
            label={`Move ${filter.name} down`}
            size={18}
            disabled={locked || index === model.filters.value.length - 1}
            onPress={() => void model.move(filter, 1)}
          />
          <IconButton
            icon={PenLine}
            label={`Edit ${filter.name}`}
            size={18}
            disabled={locked}
            onPress={edit}
          />
          <IconButton
            icon={Trash2}
            label={`Remove ${filter.name}`}
            size={18}
            disabled={locked}
            onPress={remove}
          />
        </View>
      ) : null}
    </View>
  );
}

/** A forwarding rule in the same list: its switch here, its editor under Forwarding. */
export function ForwardRow({
  model,
  rule,
  edit,
  remove,
}: {
  model: MailFiltersModel;
  rule: ForwardRule;
  edit: () => void;
  remove: () => void;
}) {
  useSignals();
  const { colors, ui } = useTheme();
  const locked = model.busy.value,
    box = model.mailboxes.value.find((row) => row.id === rule.mailboxId)?.address,
    destination = model.forwardDestinations.value.find(
      (row) => row.id === rule.destinationId,
    )?.address;
  const conditions = [
    rule.conditions.fromContains && `From contains ${rule.conditions.fromContains}`,
    rule.conditions.toContains && `To contains ${rule.conditions.toContains}`,
    rule.conditions.subjectContains && `Subject contains ${rule.conditions.subjectContains}`,
    rule.conditions.bodyContains && `Body contains ${rule.conditions.bodyContains}`,
    rule.categoryId && `Filed under ${model.categoryName.value(rule.categoryId) ?? "a category"}`,
    rule.invoiceCondition && "An invoice total matches",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <View style={{ paddingVertical: 12, gap: 4, borderTopWidth: 1, borderColor: colors.line }}>
      <View style={ui.row}>
        <Text style={[ui.body, ui.grow, { fontWeight: "600" }]}>{rule.name}</Text>
        <Text style={ui.muted}>{rule.enabled ? "On" : "Off"}</Text>
        <Switch
          accessibilityLabel={`Turn ${rule.name} ${rule.enabled ? "off" : "on"}`}
          value={rule.enabled}
          disabled={locked}
          onValueChange={(enabled) => void model.setForwardEnabled(rule, enabled)}
          trackColor={{ true: colors.accent, false: colors.line }}
        />
      </View>
      <Text style={ui.muted}>
        {conditions || "Every new message"}
        {box ? ` · In ${box}` : ""}
      </Text>
      <Text style={[ui.body, { fontSize: 15 }]}>
        Forward to {destination ?? "an address that is no longer set up"}
      </Text>
      <View style={[ui.row, { gap: 0, marginLeft: -10 }]}>
        <IconButton
          icon={PenLine}
          label={`Edit ${rule.name}`}
          size={18}
          disabled={locked}
          onPress={edit}
        />
        <IconButton
          icon={Trash2}
          label={`Remove ${rule.name}`}
          size={18}
          disabled={locked}
          onPress={remove}
        />
      </View>
    </View>
  );
}
