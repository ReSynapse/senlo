import { useComputed, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import * as SecureStore from "expo-secure-store";
import { ShieldCheck } from "lucide-react-native";
import { protection, session } from "../../services";
import { Pill } from "../../calm";
import { useTheme } from "../../styles";

const KEY = "senlo.security-nudge-dismissed.";

/** A calm, dismissible suggestion to add an authenticator; never a gate (ADR 0171). */
export function SecurityNudge() {
  useSignals();
  const { ui, colors } = useTheme();
  // Accounts whose dismissal is stored on this device, or was chosen this run.
  const dismissed = useSignal<ReadonlySet<string>>(new Set());
  const checked = useSignal<string | null>(null);
  useSignalEffect(() => {
    const id = session.user.value?.id;
    if (!id || checked.peek() === id) return;
    let alive = true;
    void SecureStore.getItemAsync(KEY + id).then(
      (value) => {
        if (!alive) return;
        if (value === "1") dismissed.value = new Set([...dismissed.peek(), id]);
        checked.value = id;
      },
      () => {
        if (alive) checked.value = id;
      },
    );
    return () => {
      alive = false;
    };
  });
  const visible = useComputed(() => {
    const user = session.user.value,
      state = session.protection.value?.state,
      ready = checked.value,
      closed = dismissed.value;
    return Boolean(
      user?.emailVerified && state === "unenrolled" && ready === user.id && !closed.has(user.id),
    );
  });
  if (!visible.value) return null;
  function dismiss() {
    const id = session.user.peek()?.id;
    if (!id) return;
    dismissed.value = new Set([...dismissed.peek(), id]);
    // Without storage the suggestion returns next launch; this one still closes.
    void SecureStore.setItemAsync(KEY + id, "1").catch(() => undefined);
  }
  return (
    <View
      accessibilityLiveRegion="polite"
      style={[
        ui.row,
        {
          flexWrap: "wrap",
          paddingHorizontal: 16,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderBottomColor: colors.line,
        },
      ]}
    >
      <ShieldCheck size={17} color={colors.accent} strokeWidth={1.8} />
      <Text style={[ui.muted, ui.grow]}>
        Add an authenticator app so a password alone can’t open your mail.
      </Text>
      <Pill label="Set up" onPress={() => protection.startSetup()} />
      <Pill label="Not now" onPress={dismiss} />
    </View>
  );
}
