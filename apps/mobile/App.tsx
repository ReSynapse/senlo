import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { StatusBar } from "expo-status-bar";
import { AppState, StyleSheet, Text, View } from "react-native";
import * as Linking from "expo-linking";
import { ForegroundRefreshModel } from "../../src/core/models/foreground-refresh.ts";
import { nativeAuthCallback } from "../../src/core/auth/native-callback.ts";
import { invitationLink } from "../../src/core/auth/invitation-link.ts";
import { BETA_SURFACES } from "../../src/core/product-surfaces.ts";
import type { PasswordResetLink } from "../../src/core/models/password-recovery.ts";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { AuthScreen } from "./src/AuthScreen";
import { MailboxScreen } from "./src/MailboxScreen";
import { Button, ErrorMessage } from "./src/components";
import { BootScreen, BrandMark, IconButton } from "./src/calm";
import { X } from "lucide-react-native";
import { organizations, protection, session, suspendAccountSecurity } from "./src/services";
import { AccountActionConfirmation, AccountProtectionScreen } from "./src/AccountProtection";
import { useTheme } from "./src/styles";
import { PasswordResetScreen } from "./src/RecoveryScreen";
import {
  API_URL,
  INVITATION_BASE_URL,
  RESET_CALLBACK_URL,
  VERIFIED_CALLBACK_URL,
} from "./src/config";
import { InvitationEntry, InvitationScreen } from "./src/InvitationScreen";
import { TermsScreen } from "./src/settings/account/Terms";
import { SecurityNudge } from "./src/settings/account/SecurityNudge";
import {
  nativeNotionFlowScope,
  nativeNotionReturn,
  receiveNotionReturn,
} from "./src/notion-authorization";

export default function App() {
  return (
    <SafeAreaProvider>
      <SessionGate />
    </SafeAreaProvider>
  );
}
function SessionGate() {
  useSignals();
  const { ui, isDark } = useTheme();
  const foreground = useSignal(AppState.currentState === "active");
  const foregroundRefresh = useModel(
    () =>
      new ForegroundRefreshModel({
        initiallyActive: foreground.peek(),
        pending: () => session.pending.peek(),
        readPending: () => session.isRefreshing.peek(),
        externalFlow: () => Boolean(nativeNotionFlowScope.peek()),
        account: () => session.primaryUser.peek()?.id ?? null,
        authority: () => session.revision.peek(),
        isReady: (account) =>
          session.status.peek() === "signed-in" &&
          !session.pending.peek() &&
          session.user.peek()?.id === account,
        refresh: (request) => session.refresh(request),
        suspend: suspendAccountSecurity,
      }),
  );
  const accountId = useComputed(() => session.user.value?.id);
  const reset = useSignal<PasswordResetLink | null>(null),
    invitation = useSignal<string | null>(null),
    invitationEntry = useSignal(false),
    linkMessage = useSignal<string | null>(null);
  const openInvitationEntry = BETA_SURFACES.invitations
    ? () => (invitationEntry.value = true)
    : undefined;
  useSignalEffect(() => {
    let alive = true,
      received = false,
      latest = 0;
    const handle = (url: string) => {
      if (!alive) return;
      const owner = session.user.peek()?.id,
        org = organizations.activeId.peek();
      if (receiveNotionReturn(url, owner && org ? `${owner}:${org}` : null)) {
        latest++;
        reset.value = null;
        invitation.value = null;
        linkMessage.value = null;
        return;
      }
      // Hidden invitations (ADR 0164 surfaces): a link then falls through like any other URL.
      const invitationId =
        BETA_SURFACES.invitations &&
        invitationLink(url, {
          origin: API_URL,
          nativeBase: INVITATION_BASE_URL,
        });
      if (invitationId) {
        latest++;
        reset.value = null;
        invitationEntry.value = false;
        invitation.value = invitationId;
        linkMessage.value = null;
        return;
      }
      const target = nativeAuthCallback(url, {
        reset: RESET_CALLBACK_URL,
        verification: VERIFIED_CALLBACK_URL,
      });
      if (!target) return;
      const version = ++latest;
      if (target.kind === "reset") {
        invitation.value = null;
        reset.value = target.link;
        linkMessage.value = null;
      } else {
        linkMessage.value = target.invalid
          ? "This verification link is invalid or has expired. Request a new one."
          : "Checking your confirmed email…";
        if (!target.invalid)
          void session.refresh({ fresh: true }).then((ok) => {
            if (!alive || version !== latest) return;
            linkMessage.value = !ok
              ? "Couldn’t refresh your account. Open Settings and tap I’ve confirmed it."
              : session.user.peek()?.emailVerified
                ? "Your email is confirmed."
                : "Sign in to finish confirming your email.";
          });
      }
    };
    const listener = Linking.addEventListener("url", ({ url }) => {
      received = true;
      handle(url);
    });
    void Linking.getInitialURL()
      .then((url) => {
        if (!received && url) handle(url);
      })
      .catch(() => {
        if (alive && !received)
          linkMessage.value = "Could not open the account link. Try opening it again.";
      });
    return () => {
      alive = false;
      listener.remove();
    };
  });
  useSignalEffect(() => {
    foregroundRefresh.requestRefresh();
    const listener = AppState.addEventListener("change", (state) => {
      foreground.value = state === "active";
      foregroundRefresh.setActive(state === "active");
    });
    return () => listener.remove();
  });
  useSignalEffect(() => {
    // Observe every blocker even when an earlier one is already set.
    void session.pending.value;
    void session.isRefreshing.value;
    void nativeNotionFlowScope.value;
    foregroundRefresh.notifyExternalState();
  });
  useSignalEffect(() => {
    const returned = nativeNotionReturn.value,
      flow = nativeNotionFlowScope.value,
      user = session.user.value?.id,
      org = organizations.activeId.value,
      status = session.status.value;
    const current = user && org ? `${user}:${org}` : null;
    if (
      status === "signed-out" ||
      (current && ((returned?.owner && returned.owner !== current) || (flow && flow !== current)))
    ) {
      nativeNotionReturn.value = null;
      nativeNotionFlowScope.value = null;
    }
  });
  useSignalEffect(() => {
    const user = accountId.value;
    const currentStatus = session.status.value;
    if (user && currentStatus === "signed-in") void organizations.load();
  });
  const status = session.status.value;
  return (
    <>
      <SafeAreaView
        style={[ui.root, !foreground.value && { opacity: 0 }]}
        importantForAccessibility={foreground.value ? "auto" : "no-hide-descendants"}
      >
        <StatusBar style={isDark ? "light" : "dark"} />
        {linkMessage.value && !reset.value ? (
          <View style={[ui.header, ui.row]}>
            <Text accessibilityLiveRegion="polite" style={[ui.muted, ui.grow]}>
              {linkMessage.value}
            </Text>
            <IconButton icon={X} label="Dismiss" onPress={() => (linkMessage.value = null)} />
          </View>
        ) : null}
        {reset.value ? (
          <PasswordResetScreen target={reset} close={() => (reset.value = null)} />
        ) : protection.replacing.value ||
          session.needsProtection.value ||
          (status === "unknown" && session.primaryUser.value) ? (
          <AccountProtectionScreen />
        ) : status === "signed-in" && session.protection.value?.termsRequired ? (
          // The server refuses private requests until the current terms are accepted.
          <TermsScreen />
        ) : invitation.value ? (
          <InvitationScreen target={invitation} close={() => (invitation.value = null)} />
        ) : status === "unknown" ? (
          <BootScreen label="Opening ReSynapse Mail…" />
        ) : status === "unavailable" ? (
          <View style={ui.content}>
            <ErrorMessage message={session.error.value || "Could not reach ReSynapse Mail."} />
            <Button
              label="Try again"
              busy={session.pending.value}
              onPress={() => void foregroundRefresh.requestRefresh()}
            />
          </View>
        ) : status === "signed-out" ? (
          <AuthScreen openInvitation={openInvitationEntry} />
        ) : organizations.switching.value ||
          (!organizations.activeId.value &&
            (organizations.status.value === "loading" || organizations.status.value === "idle")) ? (
          <BootScreen label="Opening ReSynapse Mail…" />
        ) : organizations.activeId.value ? (
          <>
            <SecurityNudge />
            <MailboxScreen
              key={`${session.user.value!.id}:${organizations.activeId.value}`}
              openInvitation={openInvitationEntry}
            />
          </>
        ) : (
          <View style={ui.content}>
            <Text accessibilityRole="header" style={ui.title}>
              Couldn’t open your mail
            </Text>
            <ErrorMessage message={organizations.error.value} />
            {organizations.notice.value ? (
              <Text style={ui.muted}>{organizations.notice.value}</Text>
            ) : null}
            <View style={ui.wrap}>
              <Button
                label="Try again"
                busy={organizations.status.value === "loading"}
                onPress={() => void organizations.load()}
              />
              <Button label="Sign out" kind="quiet" onPress={() => void session.signOut()} />
            </View>
          </View>
        )}
        {invitationEntry.value ? (
          <InvitationEntry
            close={() => (invitationEntry.value = false)}
            open={(id) => {
              invitationEntry.value = false;
              invitation.value = id;
            }}
          />
        ) : null}
        <AccountActionConfirmation />
      </SafeAreaView>
      {/* The app switcher snapshots an inactive app: show a plain cover, never mail. */}
      {foreground.value ? null : (
        <View
          style={[
            StyleSheet.absoluteFill,
            ui.root,
            { alignItems: "center", justifyContent: "center" },
          ]}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <BrandMark size={72} />
        </View>
      )}
    </>
  );
}
