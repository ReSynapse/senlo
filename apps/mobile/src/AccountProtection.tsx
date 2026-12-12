import { useEffect, type ReactNode } from "react";
import { useSignals } from "@preact/signals-react/runtime";
import { useSignal, useSignalEffect } from "@preact/signals-react";
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Share,
  Text,
  View,
} from "react-native";
import * as Linking from "expo-linking";
import { totpQrMatrix } from "../../../src/core/auth/totp-qr.ts";
import { protection as model, session, organizations } from "./services";
import { API_URL } from "./config";
import { Button, ErrorMessage, Field, Sheet } from "./components";
import { useTheme } from "./styles";
import { LoadingLine } from "./calm";
import { usePressed } from "./pressed";

export function AccountProtectionScreen() {
  useSignals();
  const { ui } = useTheme();
  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={ui.screen}
    >
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={ui.content}>
        <AccountProtectionContent />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

export function AccountProtectionContent({
  preserveForHandoff = false,
  inSettings = false,
  children,
}: {
  preserveForHandoff?: boolean;
  /** Opened from Settings, which already offers sign out (web's in-shell page). */
  inSettings?: boolean;
  /** Account sections (name, data, deletion) shown once the account is open. */
  children?: ReactNode;
}) {
  useSignals();
  const { ui, colors } = useTheme(),
    security = session.protection.value,
    setup = model.enrollment.value;
  const pressed = usePressed();
  const working = model.busy.value || session.pending.value;
  const codes = setup?.recoveryCodes ?? model.recoveryCodes.value;
  const disabled = model.busy.value || session.pending.value || model.needsRefresh.value;
  // List sessions once per account when the signed-in view opens (web parity).
  const sessionsRequested = useSignal<string | null>(null);
  useSignalEffect(() => {
    const account = session.primaryUser.value?.id,
      current = session.protection.value,
      eligible =
        session.status.value === "signed-in" &&
        !session.pending.value &&
        !model.busy.value &&
        !model.needsRefresh.value &&
        !model.sessionsLoaded.value;
    if (
      !account ||
      !eligible ||
      !current ||
      current.operatorRecoveryRequired ||
      sessionsRequested.peek() === account
    )
      return;
    sessionsRequested.value = account;
    void model.loadSessions();
  });
  useEffect(
    () => () => {
      if (preserveForHandoff && (session.pending.peek() || model.replacing.peek()))
        model.suspendInputs();
      else model.clearSecretMaterial();
    },
    [preserveForHandoff],
  );
  return (
    <View style={{ gap: 16 }}>
      {inSettings ? null : (
        <Text accessibilityRole="header" style={ui.title}>
          {session.needsProtection.value ? "Protect your account" : "Account security"}
        </Text>
      )}
      <Text selectable style={ui.muted}>
        {session.primaryUser.value?.email}
      </Text>
      {!security ? (
        <Button
          label="Check account security"
          busy={session.pending.value}
          onPress={() => void model.refresh()}
        />
      ) : security.operatorRecoveryRequired ? (
        <ErrorMessage message="This account needs operator recovery: its sign-in methods can't restore access to this environment. Follow the recovery steps in docs/account-security.md." />
      ) : security.state === "challenge-required" ? (
        <>
          <Text style={ui.body}>Confirm your authenticator before opening private mail.</Text>
          {security.authenticatorApp === false ? (
            // Passkeys are web-only for now (ADR 0234); there is no code to enter here.
            <Text style={ui.muted}>
              This account signs in with a passkey or security key, which this app cannot use yet.
              Sign in on the web. An offline recovery code also works here, but it removes your
              passkeys and asks you to set up an authenticator app.
            </Text>
          ) : null}
          {model.usingRecovery.value ? (
            <>
              <Field
                label="Offline recovery code"
                value={model.recoveryCode.value}
                onChangeText={(value) => (model.recoveryCode.value = value)}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                editable={!disabled}
              />
              <Text style={ui.muted}>
                This code works once. You will set up a replacement authenticator before reopening
                your mailbox.
              </Text>
              <Button
                label="Use recovery code"
                busy={pressed.busy("recoverFactor", working)}
                disabled={disabled}
                onPress={() => void pressed.press("recoverFactor", () => model.recoverFactor())}
              />
              <Button
                label="Use authenticator instead"
                kind="quiet"
                onPress={() => {
                  model.usingRecovery.value = false;
                  model.recoveryCode.value = "";
                }}
              />
            </>
          ) : (
            <>
              <NativeCode
                value={model.code.value}
                change={(value) => (model.code.value = value)}
                disabled={disabled}
              />
              <Button
                label="Verify authenticator"
                busy={pressed.busy("verifyFactor", working)}
                disabled={disabled}
                onPress={() => void pressed.press("verifyFactor", () => model.verifyFactor())}
              />
              <Button
                label="Use an offline recovery code"
                kind="quiet"
                onPress={() => {
                  model.usingRecovery.value = true;
                  model.code.value = "";
                }}
              />
            </>
          )}
        </>
      ) : security.state === "setup-required" ||
        security.state === "recovery-required" ||
        model.replacing.value ? (
        <>
          <Text style={ui.body}>
            {security.state === "recovery-required"
              ? "Account recovery requires a replacement authenticator. Your previous authenticator cannot reopen this account."
              : model.replacing.value && !security.enrolled
                ? "Add an authenticator app, then save your recovery codes somewhere safe."
                : model.replacing.value
                  ? "Set up a replacement authenticator and save its recovery codes. Your current authenticator keeps working until you finish."
                  : "Add an authenticator and save recovery codes before opening your mailbox."}
          </Text>
          {model.replacing.value && !security.enrolled && !setup ? (
            <Button label="Not now" kind="quiet" onPress={() => model.dismissSetup()} />
          ) : null}
          {!security.emailVerified ? (
            <>
              <Text style={ui.body}>
                Verify your email first, then check account security again.
              </Text>
              <Button
                label="Send verification link"
                kind="quiet"
                busy={pressed.busy("sendVerification", working)}
                disabled={disabled}
                onPress={() =>
                  void pressed.press("sendVerification", () => model.sendVerification())
                }
              />
            </>
          ) : !security.primaryReady ? (
            <>
              <Text style={ui.muted}>Confirm your sign-in before setting up an authenticator.</Text>
              {security.passwordAvailable ? (
                <>
                  <Field
                    label="Current password"
                    value={model.password.value}
                    onChangeText={(value) => (model.password.value = value)}
                    secureTextEntry
                    autoComplete="current-password"
                    autoCapitalize="none"
                    editable={!disabled}
                  />
                  <Button
                    label="Confirm password"
                    busy={pressed.busy("verifyPrimary", working)}
                    disabled={disabled}
                    onPress={() => void pressed.press("verifyPrimary", () => model.verifyPrimary())}
                  />
                </>
              ) : (
                <>
                  <Text style={ui.body}>
                    This app can't finish single sign-on security setup yet. Set up your
                    authenticator in account security on the web, then sign in here again.
                  </Text>
                  <Button
                    label="Open web account security"
                    kind="quiet"
                    onPress={() => void Linking.openURL(new URL("/account-security", API_URL).href)}
                  />
                </>
              )}
            </>
          ) : security.state === "recovery-required" && !security.repairReady ? (
            <>
              <Text style={ui.muted}>
                Use an unused recovery code to continue replacement setup in this session.
              </Text>
              <Field
                label="Offline recovery code"
                value={model.recoveryCode.value}
                onChangeText={(value) => (model.recoveryCode.value = value)}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                editable={!disabled}
              />
              <Button
                label="Use recovery code"
                busy={pressed.busy("recoverFactor", working)}
                disabled={disabled}
                onPress={() => void pressed.press("recoverFactor", () => model.recoverFactor())}
              />
              <Text style={ui.muted}>
                If no unused codes remain, contact your service operator using an independent
                channel.
              </Text>
            </>
          ) : !setup ? (
            <>
              {security.pendingEnrollment ? (
                <Text style={ui.muted}>
                  The previous setup was not completed. Starting again replaces its unused key and
                  codes.
                </Text>
              ) : null}
              <Button
                label={
                  security.pendingEnrollment
                    ? "Restart authenticator setup"
                    : model.replacing.value && security.enrolled
                      ? "Set up replacement"
                      : "Set up authenticator"
                }
                busy={pressed.busy("startEnrollment", working)}
                disabled={disabled || !model.canEnroll.value}
                onPress={() => void pressed.press("startEnrollment", () => model.startEnrollment())}
              />
              {model.replacing.value && security.enrolled ? (
                <Button
                  label="Keep current authenticator"
                  kind="quiet"
                  onPress={() => model.cancel()}
                />
              ) : null}
            </>
          ) : (
            <>
              <Text accessibilityRole="header" style={ui.heading}>
                Add this account to your authenticator
              </Text>
              <NativeQr uri={setup.totpUri} />
              <Text style={ui.muted}>Or enter this setup key manually:</Text>
              <Text selectable accessibilityLabel="Authenticator setup key" style={ui.body}>
                {setup.manualKey}
              </Text>
              <NativeRecoveryCodes codes={codes} />
              <NativeCode
                value={model.code.value}
                change={(value) => (model.code.value = value)}
                disabled={disabled}
              />
              <Button
                label="Finish authenticator setup"
                busy={pressed.busy("confirmEnrollment", working)}
                disabled={disabled || !model.saved.value || !model.canEnroll.value}
                onPress={() =>
                  void pressed.press("confirmEnrollment", () => model.confirmEnrollment())
                }
              />
              <Button label="Cancel setup" kind="quiet" onPress={() => model.cancel()} />
            </>
          )}
        </>
      ) : (
        <>
          {security.state === "unenrolled" ? (
            <>
              <Text style={ui.body}>
                Two-step sign-in is optional. With an authenticator app, a password alone can’t open
                your mail.
              </Text>
              <Button
                label="Set up authenticator"
                disabled={disabled}
                onPress={() => model.startSetup()}
              />
            </>
          ) : (
            <Text style={ui.body}>Two-factor authentication protects this account.</Text>
          )}
          {codes.length ? (
            <>
              <NativeRecoveryCodes codes={codes} />
              <Button
                label="Done saving codes"
                disabled={!model.saved.value}
                onPress={() => model.acknowledgeRecoveryCodes()}
              />
            </>
          ) : null}
          {security.enrolled ? (
            <>
              <Button
                label="Replace authenticator"
                kind="quiet"
                disabled={disabled || codes.length > 0}
                onPress={() => model.startReplacement()}
              />
              <Button
                label="Replace recovery codes"
                kind="quiet"
                busy={pressed.busy("regenerateRecoveryCodes", working)}
                disabled={disabled || codes.length > 0}
                onPress={() =>
                  void pressed.press("regenerateRecoveryCodes", () =>
                    model.regenerateRecoveryCodes(),
                  )
                }
              />
            </>
          ) : null}
          <Text accessibilityRole="header" style={ui.heading}>
            Signed-in sessions
          </Text>
          {model.sessions.value.length ? null : model.sessionsLoaded.value ? (
            <Text accessibilityLiveRegion="polite" style={ui.muted}>
              No signed-in sessions.
            </Text>
          ) : model.busy.value ? (
            <LoadingLine label="Loading sessions" />
          ) : (
            <Text accessibilityLiveRegion="polite" style={ui.muted}>
              Sessions not loaded.
            </Text>
          )}
          <Button
            label={model.sessionsLoaded.value ? "Refresh sessions" : "Try again"}
            kind="quiet"
            busy={pressed.busy("sessions", working)}
            disabled={disabled}
            onPress={() => void pressed.press("sessions", () => model.loadSessions())}
          />
          {/* Plain rows with hairlines, like web; no card per session. */}
          <View>
            {model.sessions.value.map((item, index) => (
              <View
                key={item.id}
                style={[
                  ui.row,
                  { paddingVertical: 10 },
                  index > 0 && { borderTopWidth: 1, borderColor: colors.line },
                ]}
              >
                <View style={ui.grow}>
                  <Text style={ui.body}>{item.current ? "This session" : "Other session"}</Text>
                  <Text style={ui.muted}>Started {new Date(item.createdAt).toLocaleString()}</Text>
                </View>
                <Button
                  label={item.current ? "Sign out" : "Revoke"}
                  accessibilityLabel={item.current ? "Sign out this session" : "Revoke session"}
                  kind="danger"
                  busy={pressed.busy(`session:${item.id}`, working)}
                  disabled={disabled}
                  onPress={() =>
                    void pressed.press(`session:${item.id}`, () => model.revokeSession(item.id))
                  }
                />
              </View>
            ))}
          </View>
          <Text style={ui.muted}>
            If you suspect someone else has access, sign out every session and revoke personal agent
            access.
          </Text>
          <Button
            label="Sign out all sessions and agents"
            kind="danger"
            busy={pressed.busy("revoke-all", working)}
            disabled={disabled}
            onPress={() => void pressed.press("revoke-all", () => model.revokeAll())}
          />
          {session.status.value === "signed-in" ? children : null}
        </>
      )}
      {model.replacing.value ? (
        <Button
          label="Cancel replacement"
          kind="quiet"
          disabled={model.busy.value}
          onPress={() => model.cancel()}
        />
      ) : null}
      <ErrorMessage message={model.error.value} />
      {model.notice.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {model.notice.value}
        </Text>
      ) : null}
      {model.needsRefresh.value ? (
        <Button label="Check account security" onPress={() => void model.refresh()} />
      ) : null}
      <Button
        label="Refresh security"
        kind="quiet"
        busy={pressed.busy("refresh", working)}
        disabled={model.busy.value || session.pending.value}
        onPress={() => void pressed.press("refresh", () => model.refresh())}
      />
      {inSettings ? null : (
        <Button
          label="Sign out"
          kind="quiet"
          disabled={session.pending.value}
          onPress={() => {
            model.cancel();
            void session.signOut();
          }}
        />
      )}
    </View>
  );
}
function NativeCode({
  value,
  change,
  disabled,
}: {
  value: string;
  change(value: string): void;
  disabled?: boolean;
}) {
  return (
    <Field
      label="Authenticator code"
      value={value}
      onChangeText={(next) => change(next.replace(/\D/g, "").slice(0, 6))}
      keyboardType="number-pad"
      textContentType="oneTimeCode"
      autoComplete="one-time-code"
      maxLength={6}
      editable={!disabled}
    />
  );
}
function NativeQr({ uri }: { uri: string }) {
  const { colors, ui } = useTheme();
  let rows: boolean[][];
  try {
    rows = totpQrMatrix(uri);
  } catch {
    return <Text style={ui.muted}>Use the manual setup key below.</Text>;
  }
  return (
    <View
      accessible
      accessibilityLabel="Authenticator setup QR code"
      style={{ alignSelf: "flex-start", padding: 12, backgroundColor: colors.codePaper }}
    >
      {rows.map((row, y) => (
        <View key={y} style={{ flexDirection: "row" }}>
          {row.map((dark, x) => (
            <View
              key={x}
              style={{
                width: 3,
                height: 3,
                backgroundColor: dark ? colors.codeInk : colors.codePaper,
              }}
            />
          ))}
        </View>
      ))}
    </View>
  );
}
function NativeRecoveryCodes({ codes }: { codes: string[] }) {
  useSignals();
  const { ui } = useTheme();
  return (
    <View style={{ gap: 12 }}>
      <Text accessibilityRole="header" style={ui.heading}>
        Save your recovery codes offline
      </Text>
      <Text style={ui.muted}>Each works once. Keep them outside your mailbox.</Text>
      {codes.map((value) => (
        <Text key={value} selectable style={ui.body}>
          {value}
        </Text>
      ))}
      <Button
        label="Save recovery codes"
        kind="quiet"
        onPress={() =>
          void Share.share({
            title: "ReSynapse Mail recovery codes",
            message:
              "ReSynapse Mail offline recovery codes\nKeep these outside your mailbox. Each works once.\n\n" +
              codes.join("\n"),
          })
        }
      />
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: model.saved.value }}
        onPress={() => (model.saved.value = !model.saved.peek())}
        style={[ui.row, { minHeight: 48 }]}
      >
        <Text style={ui.body}>
          {model.saved.value ? "Saved" : "Not saved"} · I saved these codes somewhere safe
        </Text>
      </Pressable>
    </View>
  );
}
export function AccountActionConfirmation() {
  useSignals();
  useSignalEffect(() => {
    void organizations.activeId.value;
    void organizations.myRole.value;
    void organizations.switching.value;
    return () => model.cancelAction();
  });
  const { ui } = useTheme();
  return model.pendingAction.value ? (
    <Sheet title="Confirm your action" close={() => model.cancelAction()}>
      <Text style={ui.body}>{model.actionLabel.value}</Text>
      {session.protection.value?.authenticatorApp === false ? (
        // Passkeys are web-only for now (ADR 0234): there is no code to enter here.
        <Text style={ui.body}>
          This account approves changes with a passkey or security key, which this app cannot use
          yet. Make this change in ReSynapse Mail on the web, or add an authenticator app there to
          approve changes here.
        </Text>
      ) : (
        <>
          <Text style={ui.muted}>
            Enter a fresh authenticator code to continue this reviewed action.
          </Text>
          <NativeCode
            value={model.actionCode.value}
            change={(value) => (model.actionCode.value = value)}
            disabled={model.actionBusy.value}
          />
          <ErrorMessage message={model.actionError.value} />
          <Button
            label="Confirm action"
            busy={model.actionBusy.value}
            onPress={() => void model.confirmAction()}
          />
        </>
      )}
      <Button label="Cancel action" kind="quiet" onPress={() => model.cancelAction()} />
    </Sheet>
  ) : null;
}
