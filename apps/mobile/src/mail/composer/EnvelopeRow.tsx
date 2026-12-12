import type { ReactNode } from "react";
import { Text, TextInput, View, type TextInputProps } from "react-native";
import { useTheme } from "../../styles";

/** A labelled envelope line (To, CC, Subject) on a hairline, like the web writing sheet. */
export function EnvelopeRow({
  label,
  right,
  invalid,
  ...props
}: TextInputProps & { label: string; right?: ReactNode; invalid?: boolean }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 48,
        borderBottomWidth: 1,
        borderColor: invalid ? colors.danger : colors.line,
      }}
    >
      <Text style={{ width: 62, color: colors.muted, fontSize: 15 }}>{label}</Text>
      <TextInput
        {...props}
        accessibilityLabel={label}
        placeholderTextColor={colors.muted}
        style={[
          { flex: 1, color: colors.ink, fontSize: 16, paddingVertical: 12 },
          props.editable === false && { opacity: 0.6 },
          props.style,
        ]}
      />
      {right}
    </View>
  );
}
