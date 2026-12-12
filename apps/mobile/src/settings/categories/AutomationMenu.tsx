import { useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { Forward, Zap } from "lucide-react-native";
import type { Category } from "../../../../../src/core/contracts/mail.ts";
import type { MailModel } from "../../../../../src/core/models/mail.ts";
import {
  automationSummary,
  type CategoryAutomationsModel,
} from "../../../../../src/core/models/category-automations.ts";
import { ErrorMessage, Sheet } from "../../components";
import { Pill } from "../../calm";
import { useTheme } from "../../styles";

/**
 * What a category does to new mail (web's `CategoryAutomationMenu`): a pill
 * with the current summary that opens a small sheet. Forwarding is the only
 * automation (ADR 0103, ADR 0250); it shows for owners and admins and only
 * when the host can open the forwarding page (`onForward`). Members see nothing.
 */
export function CategoryAutomationMenu({
  category,
  mail,
  automations,
  onForward,
}: {
  category: Category;
  mail: MailModel;
  automations: CategoryAutomationsModel;
  onForward?: (category: Category) => void;
}) {
  useSignals();
  const { ui } = useTheme();
  const open = useSignal(false);
  if (!automations.canManage.value || !onForward) return null;
  const rules = automations.byCategory.value.get(category.id) ?? [],
    summary = automationSummary(rules),
    busy = mail.busy.value;
  return (
    <>
      <Pill
        label={summary || "Automate"}
        icon={Zap}
        selected={Boolean(summary)}
        accessibilityLabel={`Automations for ${category.name}: ${summary || "none"}`}
        onPress={() => {
          mail.error.value = null;
          open.value = true;
        }}
      />
      {open.value ? (
        <Sheet
          title={`Automate ${category.name}`}
          close={() => (open.value = false)}
          closeDisabled={busy}
        >
          {mail.classificationAvailable.value ? null : (
            <Text style={ui.muted}>Starts once automatic sorting is on.</Text>
          )}
          <ErrorMessage message={mail.error.value} />
          <View style={{ gap: 10 }}>
            <Text accessibilityRole="header" style={ui.label}>
              Forwarding
            </Text>
            {rules.length ? (
              rules.map((rule) => (
                <Text key={rule.id} style={ui.muted}>
                  {rule.name}: {rule.enabled ? "forwards" : "paused, would forward"} to {rule.to}
                </Text>
              ))
            ) : (
              <Text style={ui.muted}>
                Send every {category.name} message to another address, like an accountant.
              </Text>
            )}
            <Pill
              label={rules.length ? "Manage forwarding" : "Forward to an address…"}
              icon={rules.length ? Zap : Forward}
              disabled={busy}
              onPress={() => {
                // One sheet at a time: iOS will not present a modal over another.
                open.value = false;
                onForward(category);
              }}
            />
            {rules.length ? null : (
              <Text style={ui.muted}>Choose {category.name} as the new rule’s category.</Text>
            )}
          </View>
        </Sheet>
      ) : null}
    </>
  );
}
