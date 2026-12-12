import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  type TextInputProps,
} from "react-native";
import type { ReactNode } from "react";
import { useTheme } from "./styles";
import { X } from "lucide-react-native";
import { IconButton, LoadingLine, PageTitle } from "./calm";

/**
 * The pill button family (DESIGN.md "Buttons"): `accent` moves the task forward, `quiet`
 * is the outlined alternative, `danger` is a row's quiet red Remove and `destructive`
 * the solid red confirm. `busy` shows a spinner on the pressed button at full strength.
 * `label` is the short visible text; `accessibilityLabel` names the target for
 * assistive tech ("Remove report.pdf"). `wide` spans the width (narrow forms only).
 */
export function Button({
  label,
  accessibilityLabel,
  onPress,
  disabled,
  busy,
  kind = "accent",
  selected,
  dotColor,
  wide,
}: {
  label: string;
  accessibilityLabel?: string;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  kind?: "accent" | "quiet" | "danger" | "destructive";
  selected?: boolean;
  dotColor?: string;
  wide?: boolean;
}) {
  const { colors, ui } = useTheme();
  const ink =
    kind === "accent"
      ? colors.accentInk
      : kind === "destructive"
        ? colors.surface
        : kind === "danger"
          ? colors.danger
          : colors.ink;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: Boolean(disabled || busy), selected, busy: Boolean(busy) }}
      disabled={disabled || busy}
      onPress={onPress}
      style={({ pressed }) => [
        ui.button,
        wide && { alignSelf: "stretch" },
        kind === "quiet" && ui.quietButton,
        kind === "danger" && ui.dangerButton,
        kind === "destructive" && ui.destructiveButton,
        selected && ui.selected,
        pressed &&
          kind !== "accent" &&
          kind !== "destructive" && { backgroundColor: colors.selection },
        disabled && !busy && ui.buttonDisabled,
      ]}
    >
      <View style={[ui.row, { maxWidth: "100%", gap: 8 }]}>
        {busy ? <ActivityIndicator size="small" color={ink} /> : null}
        {dotColor ? (
          <View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: dotColor }} />
        ) : null}
        <Text style={[ui.buttonText, { color: ink }]}>{label}</Text>
      </View>
    </Pressable>
  );
}
export function Field({
  label,
  error,
  ...props
}: TextInputProps & { label: string; error?: string }) {
  const { colors, ui } = useTheme();
  return (
    <View>
      <Text style={ui.label}>{label}</Text>
      <TextInput
        {...props}
        accessibilityLabel={label}
        placeholderTextColor={colors.muted}
        style={[
          ui.input,
          props.multiline && { minHeight: 140, textAlignVertical: "top" },
          props.style,
        ]}
      />
      {error ? (
        <Text accessibilityRole="alert" style={ui.fieldError}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}
export function ErrorMessage({ message }: { message: string | null | undefined }) {
  const { ui } = useTheme();
  return message ? (
    <Text accessibilityRole="alert" style={ui.alert}>
      {message}
    </Text>
  ) : null;
}
/** A section that is loading: the calm typing-dots line (calm.tsx). */
export function Loading({ label }: { label: string }) {
  const { ui } = useTheme();
  return (
    <View style={ui.empty}>
      <LoadingLine label={label} />
    </View>
  );
}
export function Sheet({
  title,
  close,
  children,
  footer,
  error,
  closeDisabled,
  fullHeight,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  footer?: ReactNode;
  error?: string | null;
  closeDisabled?: boolean;
  fullHeight?: boolean;
}) {
  const { ui } = useTheme();
  return (
    <Modal
      visible
      transparent
      animationType="none"
      onRequestClose={() => {
        if (!closeDisabled) close();
      }}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={ui.dialogBackdrop}
      >
        <View accessibilityViewIsModal style={[ui.dialog, fullHeight && { height: "90%" }]}>
          <View style={[ui.dialogHeader, ui.row]}>
            <Text accessibilityRole="header" style={[ui.dialogTitle, ui.grow]}>
              {title}
            </Text>
            <IconButton icon={X} label="Close" size={18} disabled={closeDisabled} onPress={close} />
          </View>
          {error ? (
            <View style={{ paddingHorizontal: 24, paddingTop: 8 }}>
              <ErrorMessage message={error} />
            </View>
          ) : null}
          <ScrollView
            style={fullHeight ? { flex: 1 } : undefined}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={[ui.content, { paddingHorizontal: 24, paddingTop: 12 }]}
          >
            {children}
          </ScrollView>
          {footer ? <View style={ui.footer}>{footer}</View> : null}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

/**
 * A view inside the mailbox shell (web's settings pages render in the mailbox
 * column the same way). The shell's top bar holds the menu, so a page has no
 * Close button; its heading and optional footer scroll with the content.
 */
export function Page({
  title,
  subtitle,
  right,
  children,
  footer,
  error,
}: {
  title: string;
  subtitle?: string | null;
  right?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  error?: string | null;
}) {
  const { ui } = useTheme();
  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={ui.screen}
    >
      <ScrollView
        style={ui.screen}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[ui.content, { paddingBottom: 48 }]}
      >
        <PageTitle title={title} subtitle={subtitle} right={right} />
        <ErrorMessage message={error} />
        {children}
      </ScrollView>
      {footer ? <View style={ui.footer}>{footer}</View> : null}
    </KeyboardAvoidingView>
  );
}
