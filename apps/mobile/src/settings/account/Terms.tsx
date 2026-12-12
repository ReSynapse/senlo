import { useModel, useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Pressable, ScrollView, Text, View } from "react-native";
import { TermsAcceptanceModel } from "../../../../../src/core/models/terms.ts";
import { api, session } from "../../services";
import { AccountSheet } from "../../AccountSheet";
import { Button, ErrorMessage } from "../../components";
import { useTheme } from "../../styles";
import { TermsLinks } from "./web-pages";

/**
 * Web's TermsAcceptance gate: the server refuses private requests until the
 * account accepts the current terms version (ADR 0153). Account security stays
 * reachable from here.
 */
export function TermsScreen() {
  useSignals();
  const { ui, colors } = useTheme();
  const model = useModel(() => new TermsAcceptanceModel(api, session));
  const security = useSignal(false);
  return (
    <ScrollView style={ui.screen} contentContainerStyle={[ui.content, { paddingTop: 34 }]}>
      <Text accessibilityRole="header" style={ui.title}>
        Review the updated terms
      </Text>
      <Text style={ui.muted}>
        The terms changed on {model.required.value}. Accept them to keep using your mail.
      </Text>
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: model.agreed.value, disabled: model.busy.value }}
        accessibilityLabel="I agree to the Terms and Acceptable Use Policy, and I have read the Privacy Policy"
        disabled={model.busy.value}
        onPress={() => (model.agreed.value = !model.agreed.peek())}
        style={[ui.row, { minHeight: 48, alignItems: "flex-start" }]}
      >
        <View
          style={{
            width: 22,
            height: 22,
            marginTop: 2,
            borderRadius: 6,
            borderWidth: 1.5,
            borderColor: model.agreed.value ? colors.accent : colors.line,
            backgroundColor: model.agreed.value ? colors.accent : "transparent",
          }}
        />
        <Text style={[ui.body, ui.grow]}>
          I agree to the Terms and Acceptable Use Policy, and I have read the Privacy Policy.
        </Text>
      </Pressable>
      <TermsLinks />
      <ErrorMessage message={model.error.value} />
      <Button
        label="Accept and continue"
        wide
        busy={model.busy.value}
        onPress={() => void model.accept()}
      />
      <Button label="Sign out" kind="quiet" onPress={() => void session.signOut()} />
      <Button label="Account security" kind="quiet" onPress={() => (security.value = true)} />
      {security.value ? <AccountSheet close={() => (security.value = false)} /> : null}
    </ScrollView>
  );
}
