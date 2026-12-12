import { useModel, useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import type { ReadonlySignal } from "@preact/signals-core";
import { Text, View, ScrollView } from "react-native";
import { InvitationModel } from "../../../src/core/models/invitation.ts";
import { invitationLink } from "../../../src/core/auth/invitation-link.ts";
import { AuthScreen } from "./AuthScreen";
import { auth, organizationPort, organizations, session } from "./services";
import { API_URL, INVITATION_BASE_URL, VERIFIED_CALLBACK_URL } from "./config";
import { Button, ErrorMessage, Field, Loading, Sheet } from "./components";
import { useTheme } from "./styles";

export function InvitationEntry({
  open,
  close,
}: {
  open: (id: string) => void;
  close: () => void;
}) {
  useSignals();
  const { ui } = useTheme(),
    value = useSignal(""),
    error = useSignal<string | null>(null);
  return (
    <Sheet title="Open an invitation" close={close} fullHeight>
      <Text style={ui.muted}>
        Paste the invitation link from your email to review and join its workspace.
      </Text>
      <Field
        label="Invitation link"
        value={value.value}
        onChangeText={(text) => {
          value.value = text;
          error.value = null;
        }}
        autoCapitalize="none"
        autoCorrect={false}
        maxLength={4096}
        keyboardType="url"
      />
      <ErrorMessage message={error.value} />
      <Button
        label="Review invitation"
        onPress={() => {
          const id = invitationLink(value.peek().trim(), {
            origin: API_URL,
            nativeBase: INVITATION_BASE_URL,
          });
          if (!id) {
            error.value = "Paste an invitation link from ReSynapse Mail.";
            return;
          }
          value.value = "";
          open(id);
        }}
      />
    </Sheet>
  );
}

export function InvitationScreen({
  target,
  close,
}: {
  target: ReadonlySignal<string | null>;
  close: () => void;
}) {
  useSignals();
  const { ui } = useTheme();
  const model = useModel(
    () => new InvitationModel(organizationPort, target, session, organizations),
  );
  const disabled = model.busy.value || session.pending.value;
  const details = model.invitation.value;
  return (
    <View style={ui.screen}>
      <View style={ui.header}>
        <Text accessibilityRole="header" style={ui.heading}>
          Workspace invitation
        </Text>
        <Button label="Back" kind="quiet" disabled={model.busy.value} onPress={close} />
      </View>
      {session.status.value === "signed-out" ? (
        <>
          <Text style={[ui.muted, { paddingHorizontal: 20 }]}>
            Sign in or create an account with the address this invitation was sent to. Your
            invitation stays open.
          </Text>
          <AuthScreen />
        </>
      ) : session.status.value !== "signed-in" ? (
        <View style={ui.content}>
          <ErrorMessage message={session.error.value} />
          <Button
            label="Refresh account"
            disabled={session.pending.value}
            onPress={() => void session.refresh({ fresh: true })}
          />
        </View>
      ) : (
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={ui.content}>
          <View style={ui.card}>
            <Text style={ui.body}>Signed in as {session.user.value?.email}.</Text>
            {model.status.value === "accepted" || model.status.value === "declined" ? (
              <>
                <Text accessibilityLiveRegion="polite" style={ui.heading}>
                  {model.status.value === "accepted"
                    ? "You joined the workspace."
                    : "Invitation declined."}
                </Text>
                <Text style={ui.muted}>Open your inbox to view current workspaces.</Text>
                <Button
                  label="Open inbox"
                  disabled={disabled}
                  onPress={() => {
                    close();
                    void organizations.load();
                  }}
                />
              </>
            ) : !session.user.value?.emailVerified ? (
              <>
                <Text style={ui.body}>
                  Confirm your recovery email first. Invitations can only be accepted from a
                  confirmed address.
                </Text>
                <Button
                  label="Send verification email"
                  disabled={disabled || model.verificationPending.value}
                  onPress={() => void model.sendVerification(auth, VERIFIED_CALLBACK_URL)}
                />
                <Button
                  label="Refresh verification"
                  kind="quiet"
                  disabled={disabled || model.verificationPending.value}
                  onPress={() => void session.refresh({ fresh: true })}
                />
              </>
            ) : (
              <>
                {model.status.value === "loading" || session.pending.value ? (
                  <Loading label="Checking your invitation…" />
                ) : null}
                {details ? (
                  <>
                    <Text style={ui.heading}>{details.organizationName}</Text>
                    <Text style={ui.body}>
                      {details.inviterEmail} invited {details.email} as {details.role}.
                    </Text>
                    <Text style={ui.muted}>
                      Joining gives you access to this workspace’s shared mail and calendar. Your
                      personal workspace stays separate.
                    </Text>
                    <Button
                      label={model.busy.value ? "Updating invitation…" : "Accept and join"}
                      disabled={!model.canAct.value}
                      onPress={() => void model.accept()}
                    />
                    <Button
                      label="Decline invitation"
                      kind="quiet"
                      disabled={!model.canAct.value}
                      onPress={() => void model.decline()}
                    />
                  </>
                ) : model.status.value === "error" ? (
                  <Button
                    label="Retry invitation"
                    disabled={disabled}
                    onPress={() => void model.load()}
                  />
                ) : null}
                <Button
                  label="Return to inbox to change account"
                  kind="quiet"
                  disabled={disabled}
                  onPress={close}
                />
                <Text style={ui.muted}>
                  If this invitation was sent to another address, return to your inbox, save
                  unfinished drafts and sign out from Workspace. Then open the invitation again.
                </Text>
              </>
            )}
            <ErrorMessage message={model.error.value} />
            {model.notice.value ? (
              <Text accessibilityLiveRegion="polite" style={ui.muted}>
                {model.notice.value}
              </Text>
            ) : null}
          </View>
        </ScrollView>
      )}
    </View>
  );
}
