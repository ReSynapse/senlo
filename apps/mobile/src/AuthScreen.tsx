import { useModel, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { signInInput } from "../../../src/core/contracts/session.ts";
import { createForm } from "../../../src/core/models/form.ts";
import { LoginFlowModel } from "../../../src/core/models/login-flow.ts";
import { RegistrationModel } from "../../../src/core/models/onboarding.ts";
import { api, session } from "./services";
import { Button, ErrorMessage, Field } from "./components";
import { useTheme } from "./styles";
import { BrandMark } from "./calm";

/** A text action under the sign-in card, like web's links; 44pt tall. */
function TextLink({ label, onPress }: { label: string; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={{ minHeight: 44, justifyContent: "center", alignSelf: "center" }}
    >
      <Text style={{ color: colors.accent, fontSize: 15, textDecorationLine: "underline" }}>
        {label}
      </Text>
    </Pressable>
  );
}
import { PasswordRequest } from "./RecoveryScreen";
import { openWebPage, webHost } from "./settings/account/web-pages";

export function AuthScreen({ openInvitation }: { openInvitation?: () => void } = {}) {
  useSignals();
  const mode = useSignal<"sign-in" | "sign-up" | "recovery">("sign-in"),
    { ui } = useTheme();
  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={ui.screen}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[ui.content, { paddingTop: 34 }]}
      >
        <View style={[ui.row, { gap: 10 }]}>
          <BrandMark size={40} />
          <Text style={ui.title}>ReSynapse Mail</Text>
        </View>
        <Text style={ui.muted}>A little space for your mail and your day.</Text>
        {mode.value === "sign-in" ? (
          <SignInForm
            onSwitch={() => (mode.value = "sign-up")}
            recover={() => (mode.value = "recovery")}
          />
        ) : mode.value === "recovery" ? (
          <PasswordRequest back={() => (mode.value = "sign-in")} />
        ) : (
          <SignUpForm onSwitch={() => (mode.value = "sign-in")} />
        )}
        {openInvitation ? <TextLink label="Open an invitation" onPress={openInvitation} /> : null}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
function SignInForm({ onSwitch, recover }: { onSwitch: () => void; recover: () => void }) {
  useSignals();
  const { ui } = useTheme();
  const flow = useModel(() => new LoginFlowModel(api, session));
  // A single-owner installation has no sign-up to offer (ADR 0254).
  const registration = useModel(() => new RegistrationModel(api));
  const form = useModel(() => {
    session.clearError();
    return createForm(signInInput, { email: "", password: "" }, (value) =>
      flow.authenticate((request) => session.signIn(value, request), "selected"),
    );
  });
  useSignalEffect(() => {
    flow.request.value = { oauthQuery: null, next: "/" };
    return () => form.reset({ cancelPending: true });
  });
  return (
    <>
      <View style={ui.card}>
        <Text accessibilityRole="header" style={ui.dialogTitle}>
          Sign in
        </Text>
        <Field
          label="Email"
          value={form.fields.email.value}
          onChangeText={(text) => (form.fields.email.value = text)}
          error={form.errors.value.email}
          keyboardType="email-address"
          // Your mail address or invited email; password managers save it as the login.
          autoComplete="username"
          textContentType="username"
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Field
          label="Password"
          value={form.fields.password.value}
          onChangeText={(text) => (form.fields.password.value = text)}
          error={form.errors.value.password}
          secureTextEntry
          autoComplete="current-password"
          textContentType="password"
          autoCapitalize="none"
          onSubmitEditing={() => void form.submit()}
        />
        <ErrorMessage message={session.error.value || form.error.value || flow.error.value} />
        <TextLink label="Forgot your password?" onPress={recover} />
        <Button
          label="Sign in"
          wide
          busy={form.submitting.value}
          onPress={() => void form.submit()}
        />
      </View>
      {registration.info.value?.signupOpen ? (
        <TextLink label="Create an account" onPress={onSwitch} />
      ) : null}
      <TextLink
        label="Resend verification email"
        onPress={() => void openWebPage("/verify-email")}
      />
    </>
  );
}
/**
 * Sign-up stays on the website: it needs Turnstile's human check (ADR 0155) and
 * records the published terms version the person accepted (ADR 0153), neither of
 * which the app can provide yet. The website asks for the friends code and the
 * chosen address; the person then signs in here with that address.
 */
function SignUpForm({ onSwitch }: { onSwitch: () => void }) {
  useSignals();
  const { ui } = useTheme();
  return (
    <View style={ui.card}>
      <Text accessibilityRole="header" style={ui.dialogTitle}>
        Create your account
      </Text>
      <Text style={ui.muted}>
        Create your account on the website, then come back and sign in with your address.
      </Text>
      <Button label={`Continue on ${webHost}`} wide onPress={() => void openWebPage("/sign-up")} />
      <TextLink label="Already have an account? Sign in" onPress={onSwitch} />
    </View>
  );
}
