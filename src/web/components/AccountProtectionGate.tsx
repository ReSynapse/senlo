import { useSignal, useSignalEffect } from "@preact/signals";
import { useLayoutEffect, useRef } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { useLocation } from "preact-iso";
import { CodeField } from "./CodeField.tsx";
import { MarketingLayout } from "./MarketingLayout.tsx";
import { Button } from "./Button.tsx";
import { usePressed } from "../lib/pressed.ts";
import { Alert } from "./Alert.tsx";
import { useBackdropDismiss } from "./useBackdropDismiss.ts";
import { useServices } from "../services.ts";
import { safeNext } from "../lib/navigation.ts";
import { TermsAcceptance } from "./TermsAcceptance.tsx";
import { lazyPage } from "../lib/lazy-page.ts";

// Most visits never need the security screen (or its QR encoder) at startup.
const AccountSecurity = lazyPage(() =>
  import("../pages/AccountSecurity.tsx").then((m) => m.AccountSecurity),
);

export function AccountProtectionGate({ children }: { children: ComponentChildren }) {
  const { session } = useServices(),
    { path, query, route } = useLocation();
  const waiting = useSignal(false);
  const protectedSurface =
    path.startsWith("/app") ||
    ["/account-security", "/consent", "/connect/resume", "/sign-in", "/sign-up"].includes(path) ||
    path.startsWith("/accept-invitation/") ||
    path.startsWith("/accept-address/");
  useSignalEffect(() => {
    const needs = session.needsProtection.value,
      status = session.status.value;
    if (needs) waiting.value = true;
    else if (status === "signed-out") waiting.value = false;
    else if (status === "signed-in" && waiting.peek()) {
      waiting.value = false;
      if (["/sign-in", "/sign-up", "/account-security"].includes(path)) {
        const raw = window.location.search.slice(1);
        route(
          new URLSearchParams(raw).has("client_id")
            ? "/connect/resume?" + new URLSearchParams({ oauth_query: raw })
            : safeNext(query.next),
          true,
        );
      }
    }
  });
  const blocked =
    protectedSurface &&
    (session.needsProtection.value ||
      (waiting.value && ["unknown", "unavailable"].includes(session.status.value)));
  // Account security stays open so a person who declines can still close the account.
  const termsBlocked =
    !blocked &&
    session.status.value === "signed-in" &&
    Boolean(session.protection.value?.termsRequired) &&
    (path.startsWith("/app") ||
      ["/consent", "/connect/resume"].includes(path) ||
      path.startsWith("/accept-invitation/") ||
      path.startsWith("/accept-address/"));
  return (
    <>
      {blocked ? (
        <MarketingLayout>
          <AccountSecurity />
        </MarketingLayout>
      ) : termsBlocked ? (
        <MarketingLayout>
          <TermsAcceptance />
        </MarketingLayout>
      ) : (
        children
      )}
      <ActionConfirmation />
    </>
  );
}

function ActionConfirmation() {
  const { protection: model, organizations, session } = useServices(),
    { url } = useLocation();
  const security = session.protection.value,
    // An account that enrolled with a passkey has no authenticator code to enter.
    hasApp = security?.authenticatorApp !== false,
    hasKey = model.passkeysAvailable.value && (security?.passkeys ?? 0) > 0;
  // Code and passkey share one busy flag; only the pressed one spins.
  const pressed = usePressed();
  const dialog = useRef<HTMLDialogElement>(null),
    dismiss = useBackdropDismiss(() => {
      if (!model.actionBusy.peek()) model.cancelAction();
    });
  useLayoutEffect(() => () => model.cancelAction(), [model, url]);
  useSignalEffect(() => {
    void organizations.activeId.value;
    void organizations.myRole.value;
    void organizations.switching.value;
    return () => model.cancelAction();
  });
  useSignalEffect(() => {
    if (model.pendingAction.value) {
      if (dialog.current && !dialog.current.open) dialog.current.showModal();
    } else dialog.current?.close();
  });
  return (
    <dialog
      ref={dialog}
      aria-labelledby="security-action-title"
      {...dismiss}
      class="confirm-dialog"
      onCancel={(event) => {
        event.preventDefault();
        model.cancelAction();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void pressed.press("code", () => model.confirmAction());
        }}
      >
        <h2 id="security-action-title">Confirm your action</h2>
        <div class="confirm-dialog-body">
          <p class="text-ink">{model.actionLabel.value}</p>
          <p>
            {hasApp
              ? "Enter a fresh code from your authenticator app."
              : "Use your passkey or security key to continue."}
          </p>
          {hasApp ? <CodeField value={model.actionCode} disabled={model.actionBusy.value} /> : null}
        </div>
        {model.actionError.value ? <Alert>{model.actionError.value}</Alert> : null}
        <div class="confirm-dialog-actions">
          <Button variant="secondary" onClick={() => model.cancelAction()}>
            Cancel
          </Button>
          {hasKey ? (
            <Button
              variant={hasApp ? "secondary" : "primary"}
              busy={pressed.busy("key", model.actionBusy.value)}
              disabled={model.actionBusy.value}
              onClick={() => void pressed.press("key", () => model.confirmActionWithPasskey())}
            >
              Use a passkey or security key
            </Button>
          ) : null}
          {hasApp ? (
            <Button
              type="submit"
              busy={pressed.busy("code", model.actionBusy.value)}
              disabled={model.actionBusy.value}
            >
              Confirm action
            </Button>
          ) : null}
        </div>
      </form>
    </dialog>
  );
}
