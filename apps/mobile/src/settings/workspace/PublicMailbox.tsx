import { useComputed, useModel, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { OnboardingModel } from "../../../../../src/core/models/onboarding.ts";
import {
  formatStorageBytes,
  SERVICE_POLICY,
} from "../../../../../src/core/contracts/service-policy.ts";
import { api, organizations, session } from "../../services";
import { Button, ErrorMessage, Field, Loading } from "../../components";
import { useTheme } from "../../styles";
import { LoadingLine } from "../../calm";

/** Web's PublicMailbox: choose or show your address (ADR 0172). */
export function PublicMailbox({ reloadMail }: { reloadMail: () => Promise<unknown> }) {
  useSignals();
  const { ui } = useTheme();
  const context = useComputed(() => {
    const account = session.user.value?.id,
      workspace = organizations.activeId.value,
      signedIn = session.status.value === "signed-in",
      pending = session.pending.value,
      switching = organizations.busy.value;
    return account && workspace && signedIn && !pending && !switching
      ? `${account}:${workspace}`
      : null;
  });
  const model = useModel(() => new OnboardingModel(api, context));
  // The address reserved at signup was just created: show its inbox.
  useSignalEffect(() => {
    if (model.autoClaimed.value) void reloadMail();
  });
  async function refresh() {
    const key = context.peek();
    if ((await model.load()) && key && key === context.peek()) await reloadMail();
  }
  async function claim() {
    const key = context.peek();
    if ((await model.claim()) && key && key === context.peek()) await reloadMail();
  }
  const verified = Boolean(session.user.value?.emailVerified);
  return (
    <View accessibilityLabel="Your address" style={{ gap: 12 }}>
      {model.status.value === "loading" ? <Loading label="Checking your address…" /> : null}
      <ErrorMessage message={model.error.value} />
      {model.reserved.value && model.busy.value ? (
        <LoadingLine label={`Setting up ${model.reserved.value}@${model.domain.value}`} />
      ) : model.domain.value && model.canCreate.value ? (
        <View style={{ gap: 10 }}>
          <Text accessibilityRole="header" style={ui.heading}>
            Choose your address
          </Text>
          <Text style={ui.muted}>
            Use this address for your mail. You can connect a custom domain later.
          </Text>
          {!verified ? (
            <Text style={ui.body}>Confirm your email address first, from Settings.</Text>
          ) : null}
          <Field
            label="Address name"
            value={model.alias.value}
            onChangeText={(value) => (model.alias.value = value)}
            editable={!model.busy.value && !model.uncertain.value}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            placeholder="your.name"
          />
          <Text accessibilityLiveRegion="polite" selectable style={ui.body}>
            {model.alias.value.trim().toLowerCase() || "your.name"}@{model.domain.value}
          </Text>
          <Text style={ui.muted}>This address is permanent.</Text>
          <Button
            label="Create address"
            busy={model.busy.value}
            disabled={model.uncertain.value || !verified}
            onPress={() => void claim()}
          />
        </View>
      ) : null}
      {model.mailbox.value ? (
        <View style={{ gap: 4 }}>
          <Text accessibilityRole="header" style={ui.heading}>
            Your default address
          </Text>
          <Text selectable style={ui.body}>
            {model.mailbox.value.address}
          </Text>
          {model.domain.value ? (
            <Text style={ui.muted}>
              You can send {model.dailySendLimit.value} messages per rolling 24 hours, with up to 10
              recipients each, and keep {formatStorageBytes(SERVICE_POLICY.workspaceStorageBytes)}{" "}
              of mail and files.
            </Text>
          ) : null}
        </View>
      ) : null}
      {model.status.value === "error" || model.uncertain.value ? (
        <>
          <Text style={ui.muted}>
            Refresh to check whether your address was saved before trying again.
          </Text>
          <Button
            label="Refresh address"
            kind="quiet"
            busy={model.busy.value}
            onPress={() => void refresh()}
          />
        </>
      ) : null}
      {model.status.value === "ready" && !model.mailbox.value && !model.canCreate.value ? (
        <Text style={ui.muted}>Connect a domain in Domains to create your address.</Text>
      ) : null}
    </View>
  );
}
