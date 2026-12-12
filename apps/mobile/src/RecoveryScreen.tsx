import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { KeyboardAvoidingView, Platform, ScrollView, Text, View } from "react-native";
import type { ReadonlySignal } from "@preact/signals-core";
import {
  PasswordRequestModel,
  PasswordResetModel,
  type PasswordResetLink,
} from "../../../src/core/models/password-recovery.ts";
import { RegistrationModel } from "../../../src/core/models/onboarding.ts";
import { api, auth, session } from "./services";
import { RESET_CALLBACK_URL } from "./config";
import { Button, ErrorMessage, Field } from "./components";
import { useTheme } from "./styles";
import { openWebPage, webHost } from "./settings/account/web-pages";

export function PasswordRequest({
  back,
  backLabel = "Back to sign in",
}: {
  back: () => void;
  backLabel?: string;
}) {
  useSignals();
  const { ui } = useTheme();
  const model = useModel(() => new PasswordRequestModel(auth, RESET_CALLBACK_URL));
  // Reset requests need the website's human check while one is configured (ADR 0155).
  const registration = useModel(() => new RegistrationModel(api));
  const { form } = model;
  return (
    <View style={ui.card}>
      <Text accessibilityRole="header" style={ui.heading}>
        Reset your password
      </Text>
      {registration.info.value?.turnstileSiteKey ? (
        <>
          <Text style={ui.body}>
            Password resets start on the website, which runs a quick human check first. Choose your
            new password there, then sign in here.
          </Text>
          <Button
            label={`Reset on ${webHost}`}
            onPress={() => void openWebPage("/forgot-password")}
          />
        </>
      ) : model.sentTo.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.body}>
          If an account exists for {model.sentTo.value}, a reset link is on its way. It expires in 1
          hour.
        </Text>
      ) : (
        <>
          <Text style={ui.muted}>
            We’ll email your recovery address a link to choose a new password.
          </Text>
          <Field
            label="Recovery email"
            value={form.fields.email.value}
            onChangeText={(text) => (form.fields.email.value = text)}
            error={form.errors.value.email}
            keyboardType="email-address"
            autoComplete="email"
            autoCapitalize="none"
            autoCorrect={false}
          />
          <ErrorMessage message={model.error.value || form.error.value} />
          <Button
            label="Send reset link"
            wide
            busy={form.submitting.value}
            onPress={() => void form.submit()}
          />
        </>
      )}
      <Button label={backLabel} kind="quiet" onPress={back} />
    </View>
  );
}

export function PasswordResetScreen({
  target,
  close,
}: {
  target: ReadonlySignal<PasswordResetLink | null>;
  close: () => void;
}) {
  useSignals();
  const { ui } = useTheme();
  const link = useComputed(() => target.value ?? { token: null, invalid: true });
  const requestAnother = useSignal(false);
  const model = useModel(() => new PasswordResetModel(auth, link));
  const { form } = model;
  useSignalEffect(() => {
    if (target.value) requestAnother.value = false;
  });
  useSignalEffect(() => {
    if (model.done.value) void session.refresh({ fresh: true });
  });
  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={ui.screen}
    >
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={ui.content}>
        <Text style={ui.title}>ReSynapse Mail</Text>
        {requestAnother.value ? (
          <PasswordRequest back={close} backLabel="Cancel recovery" />
        ) : (
          <View style={ui.card}>
            <Text accessibilityRole="header" style={ui.heading}>
              Choose a new password
            </Text>
            {model.done.value ? (
              <Text accessibilityLiveRegion="polite" style={ui.body}>
                Password changed. Other sessions were signed out.
              </Text>
            ) : (
              <>
                <Field
                  label="New password"
                  value={form.fields.password.value}
                  onChangeText={(text) => (form.fields.password.value = text)}
                  error={form.errors.value.password}
                  secureTextEntry
                  autoComplete="new-password"
                  autoCapitalize="none"
                />
                <ErrorMessage message={model.error.value || form.error.value} />
                <Button
                  label="Save password"
                  wide
                  busy={form.submitting.value}
                  disabled={link.value.invalid || !link.value.token}
                  onPress={() => void form.submit()}
                />
                <Button
                  label="Request another link"
                  kind="quiet"
                  disabled={form.submitting.value}
                  onPress={() => {
                    form.reset();
                    requestAnother.value = true;
                  }}
                />
              </>
            )}
            <Button
              label={model.done.value ? "Done" : "Cancel reset"}
              kind="quiet"
              disabled={form.submitting.value}
              onPress={close}
            />
          </View>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
