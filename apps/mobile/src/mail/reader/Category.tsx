import { useState } from "react";
import { useSignals } from "@preact/signals-react/runtime";
import { Pressable, Text, View } from "react-native";
import { Check, Tag } from "lucide-react-native";
import type { Mail } from "../../../../../src/core/contracts/mail.ts";
import type { MailModel } from "../../../../../src/core/models/mail.ts";
import { Sheet } from "../../components";
import { useTheme } from "../../styles";

/** The category beside the subject, and the model's unsure pick while it has none (ADR 0219). */
export function ReaderCategory({ mail, message }: { mail: MailModel; message: Mail }) {
  useSignals();
  const { colors, categoryColors, ui } = useTheme();
  const [picking, setPicking] = useState(false);
  const categories = mail.categories.value;
  const current = categories.find((category) => category.id === message.categoryId);
  const suggested = message.categoryId
    ? undefined
    : categories.find((category) => category.id === message.suggestedCategoryId);
  const busy = mail.busy.value;
  const chip = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    alignSelf: "flex-start" as const,
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.line,
    opacity: busy ? 0.5 : 1,
  };
  const choose = (categoryId: string | null) => {
    setPicking(false);
    if (categoryId !== message.categoryId) void mail.patch(message.id, { categoryId });
  };
  return (
    <View style={ui.wrap}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Message category: ${current?.name ?? "Uncategorized"}`}
        accessibilityHint="Choose another category"
        disabled={busy}
        hitSlop={4}
        onPress={() => setPicking(true)}
        style={chip}
      >
        {current ? (
          <View
            style={{
              width: 8,
              height: 8,
              borderRadius: 4,
              backgroundColor: categoryColors[current.color],
            }}
          />
        ) : (
          <Tag size={13} color={colors.muted} strokeWidth={1.8} />
        )}
        <Text style={{ color: current ? colors.ink : colors.muted, fontSize: 13 }}>
          {current?.name ?? "Uncategorized"}
        </Text>
      </Pressable>
      {suggested ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Use suggested category ${suggested.name}`}
          disabled={busy}
          hitSlop={4}
          onPress={() => void mail.patch(message.id, { categoryId: suggested.id })}
          style={[chip, { borderStyle: "dashed" }]}
        >
          <View
            style={{
              width: 8,
              height: 8,
              borderRadius: 4,
              borderWidth: 1.5,
              borderColor: categoryColors[suggested.color],
            }}
          />
          <Text style={{ color: colors.ink, fontSize: 13 }}>{suggested.name}?</Text>
        </Pressable>
      ) : null}
      {picking ? (
        <Sheet title="Category" close={() => setPicking(false)}>
          {[{ id: null, name: "Uncategorized", color: null }, ...categories].map((category) => {
            const selected = (message.categoryId ?? null) === category.id;
            return (
              <Pressable
                key={category.id ?? "none"}
                accessibilityRole="radio"
                accessibilityState={{ checked: selected, disabled: busy }}
                accessibilityLabel={category.name}
                disabled={busy}
                onPress={() => choose(category.id)}
                style={({ pressed }) => [
                  ui.row,
                  {
                    minHeight: 48,
                    paddingHorizontal: 12,
                    borderRadius: 12,
                    backgroundColor: pressed || selected ? colors.selection : "transparent",
                  },
                ]}
              >
                <View
                  style={{
                    width: 9,
                    height: 9,
                    borderRadius: 5,
                    backgroundColor: category.color ? categoryColors[category.color] : colors.line,
                  }}
                />
                <Text style={[ui.body, ui.grow]} numberOfLines={1}>
                  {category.name}
                </Text>
                {selected ? <Check size={16} color={colors.accent} strokeWidth={2} /> : null}
              </Pressable>
            );
          })}
        </Sheet>
      ) : null}
    </View>
  );
}
