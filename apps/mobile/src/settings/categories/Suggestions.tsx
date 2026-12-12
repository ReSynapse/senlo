import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { Plus } from "lucide-react-native";
import type { CategorySuggestionsModel } from "../../../../../src/core/models/category-suggestions.ts";
import type { MailModel } from "../../../../../src/core/models/mail.ts";
import { Pill } from "../../calm";
import { useTheme } from "../../styles";
import { usePressed } from "../../pressed";
import { CategoryDot } from "./CategoryDot";

/**
 * Catalog categories offered once enough uncategorised mail fits them
 * (ADR 0219). Add creates the category and files those messages; Not now
 * clears the suggestion until new mail points at it again.
 */
export function CategorySuggestions({
  suggestions,
  mail,
  acted,
}: {
  suggestions: CategorySuggestionsModel;
  mail: MailModel;
  /** Called before an action so the page can clear its own status line. */
  acted?: () => void;
}) {
  useSignals();
  const { ui } = useTheme();
  const pressed = usePressed();
  const list = suggestions.suggestions.value,
    busy = suggestions.busy.value;
  if (!list.length) return null;
  return (
    <View accessibilityLabel="Suggested categories" style={{ gap: 8 }}>
      <Text accessibilityRole="header" style={ui.label}>
        Suggested for you
      </Text>
      {list.map((suggestion) => (
        <View key={suggestion.key} style={[ui.card, { borderStyle: "dashed" }]}>
          <View style={ui.row}>
            <CategoryDot color={suggestion.color} suggested />
            <Text style={[ui.heading, ui.grow]}>{suggestion.name}</Text>
          </View>
          <Text style={ui.muted}>
            {suggestion.count} recent {suggestion.count === 1 ? "message looks" : "messages look"}{" "}
            like this. {suggestion.description}
          </Text>
          <View style={ui.wrap}>
            <Pill
              label="Add"
              icon={Plus}
              tone="accent"
              accessibilityLabel={`Add category ${suggestion.name}`}
              busy={pressed.busy(`add:${suggestion.key}`, busy)}
              disabled={busy || mail.busy.value}
              onPress={() => {
                acted?.();
                void pressed.press(`add:${suggestion.key}`, () =>
                  suggestions.accept(suggestion.key),
                );
              }}
            />
            <Pill
              label="Not now"
              accessibilityLabel={`Dismiss suggestion ${suggestion.name}`}
              busy={pressed.busy(`dismiss:${suggestion.key}`, busy)}
              disabled={busy}
              onPress={() => {
                acted?.();
                void pressed.press(`dismiss:${suggestion.key}`, () =>
                  suggestions.dismiss(suggestion.key),
                );
              }}
            />
          </View>
        </View>
      ))}
    </View>
  );
}
