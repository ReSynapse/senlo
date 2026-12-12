import { useEffect, useRef, useState, type ReactNode } from "react";
import { AppState, Pressable, Switch, Text, TextInput, View } from "react-native";
import { ChevronDown, ChevronRight } from "lucide-react-native";
import { Pill } from "../../calm";
import { useTheme } from "../../styles";

/** A labelled on/off switch: web's checkboxes and switches on the settings pages. */
export function ToggleRow({
  label,
  value,
  onChange,
  disabled,
  accessibilityLabel,
}: {
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  accessibilityLabel?: string;
}) {
  const { colors, ui } = useTheme();
  return (
    <View style={[ui.row, { minHeight: 44 }]}>
      <Text style={[ui.body, ui.grow, disabled && { opacity: 0.6 }]}>{label}</Text>
      <Switch
        accessibilityLabel={accessibilityLabel ?? label}
        value={value}
        disabled={disabled}
        onValueChange={onChange}
        trackColor={{ true: colors.accent, false: colors.line }}
      />
    </View>
  );
}

/** One choice among a few, as pills: web's selects and radio groups. */
export function Choices<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  const { ui } = useTheme();
  return (
    <View>
      <Text style={ui.label}>{label}</Text>
      <View accessibilityRole="radiogroup" accessibilityLabel={label} style={ui.wrap}>
        {options.map((option) => (
          <Pill
            key={option.value}
            label={option.label}
            accessibilityLabel={`${label}: ${option.label}`}
            selected={option.value === value}
            disabled={disabled}
            onPress={() => onChange(option.value)}
          />
        ))}
      </View>
    </View>
  );
}

/** Optional detail behind one quiet line, collapsed at first (DESIGN.md). */
export function Disclosure({ label, children }: { label: string; children: ReactNode }) {
  const { colors, ui } = useTheme();
  const [open, setOpen] = useState(false);
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <View style={{ gap: 8 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={[ui.row, { minHeight: 44, gap: 6 }]}
      >
        <Icon size={16} color={colors.muted} strokeWidth={1.8} />
        <Text style={[ui.muted, { fontWeight: "500" }]}>{label}</Text>
      </Pressable>
      {open ? <View style={{ gap: 8 }}>{children}</View> : null}
    </View>
  );
}

/**
 * Native counterpart of web's `useRefreshOnReturn`: `load` runs when the app
 * returns to the foreground, unless a load is pending, a text field has focus
 * or `when()` is false (busy, unsaved edits, an open review).
 */
export function useRefreshOnForeground(load: () => unknown, when: () => boolean = () => true) {
  const latest = useRef({ load, when });
  useEffect(() => {
    latest.current = { load, when };
  });
  useEffect(() => {
    let pending = false;
    const listener = AppState.addEventListener("change", (state) => {
      if (state !== "active" || pending || TextInput.State.currentlyFocusedInput()) return;
      if (!latest.current.when()) return;
      pending = true;
      void Promise.resolve()
        .then(() => latest.current.load())
        .catch(() => undefined)
        .finally(() => (pending = false));
    });
    return () => listener.remove();
  }, []);
}
