import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals";
import { useLocation } from "preact-iso";
import { useContext, useLayoutEffect } from "preact/hooks";
import { totpQrMatrix } from "../../core/auth/totp-qr.ts";
import {
  AccountDeletionModel,
  accountDeletionOutcome,
} from "../../core/models/account-deletion.ts";
import { AccountNameModel } from "../../core/models/account-name.ts";
import { DataExportModel, dataExportFileName } from "../../core/models/data-export.ts";
import type { DataExport } from "../../core/contracts/data-export.ts";
import { Alert, Notice } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { CodeField } from "../components/CodeField.tsx";
import { ConfirmationDialog } from "../components/ConfirmationDialog.tsx";
import { Loading } from "../components/Loading.tsx";
import { TextField } from "../components/TextField.tsx";
import { safeNext } from "../lib/navigation.ts";
import { InWorkspaceShell } from "../lib/workspace-shell.ts";
import { usePressed } from "../lib/pressed.ts";
import { useRefreshOnReturn } from "../lib/use-refresh-on-return.ts";
import { useServices } from "../services.ts";
import { surfaces } from "../lib/surfaces.ts";

/** Which button started the protection model's shared busy work (DESIGN.md "Loading"). */
type Pressed = ReturnType<typeof usePressed>;

function downloadCodes(codes: string[]) {
  const url = URL.createObjectURL(
    new Blob(
      [
        "ReSynapse Mail offline recovery codes\nKeep these outside your mailbox. Each code works once.\n\n" +
          codes.join("\n") +
          "\n",
      ],
      { type: "text/plain" },
    ),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "resynapse-mail-recovery-codes.txt";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function LocalQr({ uri }: { uri: string }) {
  let rows: boolean[][];
  try {
    rows = totpQrMatrix(uri);
  } catch {
    return <p class="text-sm text-muted">Use the manual setup key below.</p>;
  }
  const size = rows.length + 8;
  return (
    <svg
      role="img"
      aria-label="Scan with your authenticator app"
      viewBox={`0 0 ${size} ${size}`}
      class="h-52 w-52 max-w-full bg-code-paper text-code-ink"
      shape-rendering="crispEdges"
    >
      {rows.flatMap((row, y) =>
        row.map((dark, x) =>
          dark ? (
            <rect key={`${y}:${x}`} x={x + 4} y={y + 4} width="1" height="1" fill="currentColor" />
          ) : null,
        ),
      )}
    </svg>
  );
}

/** This screen can render with only a restricted primary identity. */
export function AccountSecurity() {
  const { session, protection: model } = useServices(),
    { query, url } = useLocation();
  // Inside the mailbox shell the rail offers sign out and the inbox.
  const inShell = useContext(InWorkspaceShell);
  useLayoutEffect(() => () => model.clearSecretMaterial(), [model, url]);
  const security = session.protection.value,
    setup = model.enrollment.value,
    passkeySetup = model.passkeySetup.value;
  const codes = setup?.recoveryCodes ?? model.recoveryCodes.value;
  // An account that enrolled with a passkey has no authenticator app (ADR 0234).
  const hasApp = security?.authenticatorApp !== false,
    canUseKey = model.passkeysAvailable.value && (security?.passkeys ?? 0) > 0,
    // Neither an authenticator app nor a key (a restore can leave this): only an
    // offline recovery code opens the account.
    noFactor = !hasApp && (security?.passkeys ?? 0) === 0;
  const disabled = model.busy.value || session.pending.value || model.needsRefresh.value;
  const pressed = usePressed(),
    running = (key: string) => pressed.busy(key, model.busy.value);
  // A refresh waits on the session, not the model; remember which button asked for it.
  const refreshing = useSignal<string | null>(null);
  async function refresh(key: string) {
    refreshing.value = key;
    try {
      await model.refresh();
    } finally {
      refreshing.value = null;
    }
  }
  const savedCodes = useComputed(() => model.saved.value);
  useSignalEffect(() => {
    const state = session.status.value;
    if (state === "signed-out" || state === "unavailable") model.clearSecretMaterial();
  });
  // List sessions once per account when the signed-in view opens; returning to
  // the tab reloads them while nothing else is in progress here.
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
    void model.loadSessions().then(() => model.loadPasskeys());
  });
  useRefreshOnReturn(
    () => model.loadSessions().then(() => model.loadPasskeys()),
    () =>
      session.status.peek() === "signed-in" &&
      !session.pending.peek() &&
      !model.busy.peek() &&
      !model.needsRefresh.peek() &&
      model.sessionsLoaded.peek() &&
      !model.enrollment.peek() &&
      !model.passkeySetup.peek() &&
      !model.recoveryCodes.peek().length &&
      !model.replacing.peek() &&
      !model.error.peek(),
  );
  return (
    <section class="flex w-full flex-col gap-6" aria-label="Account security">
      <div>
        <h1 class="text-2xl font-semibold tracking-tight">
          {session.needsProtection.value ? "Protect your account" : "Account security"}
        </h1>
        <p class="mt-2 text-sm text-muted">{session.primaryUser.value?.email}</p>
      </div>
      {session.status.value === "signed-out" ? (
        <p>
          <a class="text-accent underline" href="/sign-in">
            Sign in to continue
          </a>
        </p>
      ) : !security ? (
        <div class="flex flex-col items-start gap-3">
          {session.pending.value && refreshing.value !== "check" ? (
            <Loading label="Checking account security…" />
          ) : (
            <p role="status">Account security could not be checked.</p>
          )}
          <Button busy={refreshing.value === "check"} onClick={() => void refresh("check")}>
            Check account security
          </Button>
        </div>
      ) : security.operatorRecoveryRequired ? (
        <Alert>
          This account needs operator recovery: its sign-in methods can't restore access to this
          environment. Follow the recovery steps in docs/account-security.md.
        </Alert>
      ) : security.state === "challenge-required" ? (
        <>
          <p class="text-sm text-muted">
            {noFactor
              ? "This account has no passkey or security key left. Use an offline recovery code to set up new sign-in protection."
              : hasApp
                ? "Confirm your authenticator before opening private mail."
                : "Confirm with your passkey or security key before opening private mail."}
          </p>
          {model.usingRecovery.value || noFactor ? (
            <form
              class="flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void pressed.press("recover", () => model.recoverFactor());
              }}
            >
              <TextField
                label="Offline recovery code"
                value={model.recoveryCode}
                autoComplete="off"
                disabled={disabled}
              />
              <p class="text-sm text-muted">
                This code works once and removes your passkeys and security keys. You will set up
                replacement sign-in protection before reopening your mailbox.
              </p>
              <Button type="submit" busy={running("recover")} disabled={disabled}>
                Use recovery code
              </Button>
              {noFactor ? (
                <p class="text-sm text-muted">
                  With no unused code left, contact your service operator using an independent
                  channel.
                </p>
              ) : (
                <Button
                  variant="ghost"
                  onClick={() => {
                    model.usingRecovery.value = false;
                    model.recoveryCode.value = "";
                  }}
                >
                  {hasApp ? "Use authenticator instead" : "Use a passkey instead"}
                </Button>
              )}
            </form>
          ) : (
            <form
              class="flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void pressed.press("verify", () => model.verifyFactor());
              }}
            >
              {hasApp ? (
                <>
                  <CodeField value={model.code} disabled={disabled} />
                  <Button type="submit" busy={running("verify")} disabled={disabled}>
                    Verify authenticator
                  </Button>
                </>
              ) : null}
              {canUseKey ? (
                <Button
                  variant={hasApp ? "secondary" : "primary"}
                  busy={running("verify-key")}
                  disabled={disabled}
                  onClick={() =>
                    void pressed.press("verify-key", () => model.verifyFactorWithPasskey())
                  }
                >
                  Use a passkey or security key
                </Button>
              ) : !hasApp ? (
                <p class="text-sm">
                  This browser can't use your passkey. Sign in on a device that has it, or use an
                  offline recovery code.
                </p>
              ) : null}
              <Button
                variant="ghost"
                onClick={() => {
                  model.usingRecovery.value = true;
                  model.code.value = "";
                }}
              >
                Use an offline recovery code
              </Button>
            </form>
          )}
        </>
      ) : security.state === "setup-required" ||
        security.state === "recovery-required" ||
        model.replacing.value ? (
        <>
          <p class="text-sm text-muted">
            {security.state === "recovery-required"
              ? "Account recovery requires replacement sign-in protection. Your previous authenticator, passkeys and security keys cannot reopen this account."
              : model.replacing.value && !security.enrolled
                ? "Add a passkey or an authenticator app, then save your recovery codes somewhere safe."
                : model.replacing.value
                  ? "Set up a replacement authenticator and save its recovery codes. Your current authenticator keeps working until you finish."
                  : "Add an authenticator and save recovery codes before opening your mailbox."}
          </p>
          {!security.emailVerified ? (
            <div class="flex flex-col items-start gap-3">
              <p class="text-sm">Verify your email first, then check account security again.</p>
              <Button
                variant="secondary"
                busy={running("verification")}
                disabled={disabled}
                onClick={() => void pressed.press("verification", () => model.sendVerification())}
              >
                Send verification link
              </Button>
            </div>
          ) : !security.primaryReady ? (
            <div class="flex flex-col gap-4">
              <p class="text-sm text-muted">
                Confirm your sign-in before setting up an authenticator.
              </p>
              {security.passwordAvailable ? (
                <form
                  class="flex flex-col gap-4"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void pressed.press("primary", () => model.verifyPrimary());
                  }}
                >
                  <TextField
                    label="Current password"
                    type="password"
                    autoComplete="current-password"
                    value={model.password}
                    disabled={disabled}
                  />
                  <Button type="submit" busy={running("primary")} disabled={disabled}>
                    Confirm password
                  </Button>
                </form>
              ) : (
                <Button
                  busy={running("sso")}
                  disabled={disabled}
                  onClick={() =>
                    void pressed
                      .press("sso", () =>
                        model.primarySso(
                          "/account-security?" +
                            new URLSearchParams({ next: safeNext(query.next) }),
                        ),
                      )
                      .then((url) => {
                        if (url) window.location.assign(url);
                      })
                  }
                >
                  Confirm with SSO
                </Button>
              )}
              {canUseKey && security.state !== "recovery-required" ? (
                // A passkey that verifies its user confirms the person without a password.
                <div>
                  <Button
                    variant="secondary"
                    busy={running("primary-key")}
                    disabled={disabled}
                    onClick={() =>
                      void pressed.press("primary-key", () => model.verifyFactorWithPasskey(true))
                    }
                  >
                    Confirm with a passkey
                  </Button>
                </div>
              ) : null}
            </div>
          ) : security.state === "recovery-required" && !security.repairReady ? (
            <form
              class="flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void pressed.press("recover", () => model.recoverFactor());
              }}
            >
              <p class="text-sm text-muted">
                Use an unused recovery code to continue replacement setup in this session.
              </p>
              <TextField
                label="Offline recovery code"
                value={model.recoveryCode}
                autoComplete="off"
                disabled={disabled}
              />
              <Button type="submit" busy={running("recover")} disabled={disabled}>
                Use recovery code
              </Button>
              <p class="text-sm text-muted">
                If no unused codes remain, contact your service operator using an independent
                channel.
              </p>
            </form>
          ) : passkeySetup ? (
            <PasskeyCreate disabled={disabled} pressed={pressed} />
          ) : !setup ? (
            <div class="flex flex-col items-start gap-3">
              {security.pendingEnrollment ? (
                <p class="text-sm text-muted">
                  The previous setup was not completed. Starting again replaces its unused key and
                  codes.
                </p>
              ) : null}
              <Button
                disabled={disabled || !model.canEnroll.value}
                busy={running("enroll")}
                onClick={() => void pressed.press("enroll", () => model.startEnrollment())}
              >
                {security.pendingEnrollment
                  ? "Restart authenticator setup"
                  : model.replacing.value && security.enrolled
                    ? "Set up replacement"
                    : "Set up authenticator"}
              </Button>
              {model.replacing.value && security.enrolled ? null : (
                // A first factor, or the replacement after a recovery code, may be a passkey.
                <PasskeyAdd
                  enroll
                  label="Use a passkey or security key instead"
                  disabled={disabled || !model.canEnroll.value}
                  pressed={pressed}
                />
              )}
            </div>
          ) : (
            <form
              class="flex flex-col gap-5"
              onSubmit={(event) => {
                event.preventDefault();
                void pressed.press("confirm-enroll", () => model.confirmEnrollment());
              }}
            >
              <div class="flex flex-col items-start gap-3">
                <h2 class="text-base font-semibold">Add this account to your authenticator</h2>
                <LocalQr uri={setup.totpUri} />
                <p class="text-sm text-muted">Or enter this setup key manually:</p>
                <code
                  aria-label="Authenticator setup key"
                  class="max-w-full break-all rounded-control bg-canvas p-3 text-sm select-all"
                >
                  {setup.manualKey}
                </code>
              </div>
              <RecoveryCodes
                codes={codes}
                saved={savedCodes.value}
                setSaved={(value) => (model.saved.value = value)}
              />
              <CodeField value={model.code} disabled={disabled} />
              <Button
                type="submit"
                disabled={disabled || !model.saved.value || !model.canEnroll.value}
                busy={running("confirm-enroll")}
              >
                Finish authenticator setup
              </Button>
              <Button variant="ghost" onClick={() => model.cancel()}>
                Cancel setup
              </Button>
            </form>
          )}
        </>
      ) : (
        <>
          {security.state === "unenrolled" ? (
            <div class="flex flex-col items-start gap-3">
              <p class="text-sm">
                Two-step sign-in is optional. With a passkey, security key or authenticator app, a
                password alone can't open your mail.
              </p>
              {/* Setup needs a verified email; say so here instead of after the click. */}
              {security.emailVerified ? null : (
                <p class="text-sm text-muted">
                  Confirm your email address first, then set it up here.
                </p>
              )}
              <div class="flex flex-wrap gap-2">
                {passkeySetup ? null : (
                  <Button
                    disabled={disabled || !security.emailVerified}
                    onClick={() => model.startSetup()}
                  >
                    Set up authenticator
                  </Button>
                )}
                <PasskeyAdd
                  enroll
                  label="Set up a passkey"
                  disabled={disabled || !security.emailVerified}
                  pressed={pressed}
                />
              </div>
            </div>
          ) : (
            <p class="text-sm">Two-factor authentication protects this account.</p>
          )}
          {codes.length ? (
            <>
              <RecoveryCodes
                codes={codes}
                saved={savedCodes.value}
                setSaved={(value) => (model.saved.value = value)}
              />
              <Button
                disabled={!model.saved.value}
                onClick={() => model.acknowledgeRecoveryCodes()}
              >
                Done saving codes
              </Button>
            </>
          ) : null}
          {security.enrolled ? (
            <div class="flex flex-wrap gap-3">
              <Button
                variant="secondary"
                disabled={disabled || codes.length > 0}
                onClick={() => model.startReplacement()}
              >
                {hasApp ? "Replace authenticator" : "Add authenticator app"}
              </Button>
              <Button
                variant="secondary"
                busy={running("codes")}
                disabled={disabled || codes.length > 0}
                onClick={() => void pressed.press("codes", () => model.regenerateRecoveryCodes())}
              >
                Replace recovery codes
              </Button>
            </div>
          ) : null}
          {security.enrolled ? (
            <Passkeys disabled={disabled || codes.length > 0} pressed={pressed} />
          ) : null}
          <div class="flex flex-col gap-3 border-t border-line pt-5">
            <h2 class="text-base font-semibold">Signed-in sessions</h2>
            {model.sessions.value.length ? null : (
              <p class="text-sm text-muted" role="status">
                {model.sessionsLoaded.value
                  ? "No signed-in sessions."
                  : model.busy.value && !running("sessions")
                    ? "Loading sessions…"
                    : "Sessions not loaded."}
              </p>
            )}
            {model.sessionsLoaded.value || (model.busy.value && !running("sessions")) ? null : (
              <div>
                <Button
                  variant="secondary"
                  busy={running("sessions")}
                  disabled={disabled}
                  onClick={() => void pressed.press("sessions", () => model.loadSessions())}
                >
                  Try again
                </Button>
              </div>
            )}
            <ul class="divide-y divide-line">
              {model.sessions.value.map((item) => (
                <li
                  key={item.id}
                  class="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"
                >
                  <span>
                    {item.current ? "This session" : "Other session"}
                    <br />
                    <span class="text-muted">
                      Started{" "}
                      {new Date(item.createdAt).toLocaleString(undefined, {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}
                    </span>
                  </span>
                  <Button
                    variant="ghost"
                    busy={running(`session:${item.id}`)}
                    disabled={disabled}
                    onClick={() =>
                      void pressed.press(`session:${item.id}`, () => model.revokeSession(item.id))
                    }
                  >
                    {item.current ? "Sign out this session" : "Sign out"}
                  </Button>
                </li>
              ))}
            </ul>
            <p class="text-sm text-muted">
              If you think someone else got in, sign out everywhere and disconnect your agents.
            </p>
            <Button
              variant="danger"
              busy={running("revoke-all")}
              disabled={disabled}
              onClick={() => void pressed.press("revoke-all", () => model.revokeAll())}
            >
              Sign out all sessions and agents
            </Button>
          </div>
          {session.status.value === "signed-in" ? (
            <>
              <AccountName disabled={disabled} />
              {/* A single owner keeps their data through backups and Import / export, and
                  must not delete the only account by accident (ADR 0254). */}
              {surfaces.accountSelfService ? (
                <>
                  <DownloadData disabled={disabled} />
                  <DeleteAccount disabled={disabled} />
                </>
              ) : null}
            </>
          ) : null}
        </>
      )}
      {/* One way out of setup; QR and passkey steps carry their own Cancel. */}
      {model.replacing.value && !setup && !passkeySetup ? (
        <div>
          <Button
            variant="ghost"
            disabled={model.busy.value && Boolean(security?.enrolled)}
            onClick={() => (security?.enrolled ? model.cancel() : model.dismissSetup())}
          >
            {security?.enrolled ? "Keep current authenticator" : "Not now"}
          </Button>
        </div>
      ) : null}
      {model.error.value ? <Alert>{model.error.value}</Alert> : null}
      {model.notice.value ? <Notice>{model.notice.value}</Notice> : null}
      {model.needsRefresh.value ? (
        <Button
          variant="secondary"
          busy={refreshing.value === "needs-refresh"}
          onClick={() => void refresh("needs-refresh")}
        >
          Check account security
        </Button>
      ) : null}
      {session.primaryUser.value && !inShell ? (
        <div class="flex flex-wrap gap-3 border-t border-line pt-4">
          <Button
            variant="ghost"
            disabled={session.pending.value}
            onClick={() => {
              model.cancel();
              void session.signOut();
            }}
          >
            Sign out
          </Button>
          <Button
            variant="ghost"
            busy={refreshing.value === "refresh"}
            disabled={model.busy.value || session.pending.value}
            onClick={() => void refresh("refresh")}
          >
            Refresh security
          </Button>
          {session.status.value === "signed-in" ? (
            <a class="self-center text-sm text-accent underline" href={safeNext(query.next)}>
              Open inbox
            </a>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/**
 * Adding a key in two steps. First the approval, made for this add and never
 * taken from an earlier sign-in (ADR 0234): the password when the account has
 * no sign-in protection yet (`enroll`), otherwise a new authenticator code or an
 * existing key. Only then does the device create the key (`PasskeyCreate`).
 */
function PasskeyAdd({
  enroll = false,
  label,
  disabled,
  pressed,
}: {
  enroll?: boolean;
  label: string;
  disabled: boolean;
  pressed: Pressed;
}) {
  const { protection: model, session } = useServices();
  const open = useSignal(false);
  const security = session.protection.value,
    hasApp = security?.authenticatorApp !== false,
    hasKey = (security?.passkeys ?? 0) > 0;
  if (model.passkeySetup.value) return <PasskeyCreate disabled={disabled} pressed={pressed} />;
  if (!model.passkeysAvailable.value) return null;
  const close = () => {
    open.value = false;
    model.cancelPasskey();
  };
  const start = (proof: "password" | "code" | "passkey") =>
    void pressed
      .press(proof === "passkey" ? "add-key-existing" : "add-key", () => model.startPasskey(proof))
      .then((ok) => {
        if (ok) open.value = false;
      });
  if (!open.value)
    return (
      <div>
        <Button
          variant="secondary"
          disabled={disabled}
          onClick={() => {
            model.cancelPasskey();
            open.value = true;
          }}
        >
          {label}
        </Button>
      </div>
    );
  return (
    <form
      class="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        start(enroll ? "password" : "code");
      }}
    >
      <p class="text-sm">
        {enroll
          ? "Enter your password to set up a passkey. A passkey signs in without it afterwards."
          : "Confirm it's you to add a key. An earlier sign-in or approval is not enough."}
      </p>
      {enroll ? (
        <TextField
          label="Current password"
          type="password"
          autoComplete="current-password"
          value={model.password}
          disabled={disabled}
        />
      ) : hasApp ? (
        <CodeField value={model.code} disabled={disabled} />
      ) : null}
      <div class="flex flex-wrap gap-3">
        {enroll || hasApp ? (
          <Button
            type="submit"
            busy={pressed.busy("add-key", model.busy.value)}
            disabled={disabled}
          >
            Continue
          </Button>
        ) : null}
        {!enroll && hasKey ? (
          <Button
            variant={hasApp ? "secondary" : "primary"}
            busy={pressed.busy("add-key-existing", model.busy.value)}
            disabled={disabled}
            onClick={() => start("passkey")}
          >
            Confirm with an existing key
          </Button>
        ) : null}
        <Button variant="ghost" disabled={model.busy.value} onClick={close}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** The second step of adding a key: name it, then the device creates it. For a
 * first factor the recovery codes are saved before anything is created. */
function PasskeyCreate({ disabled, pressed }: { disabled: boolean; pressed: Pressed }) {
  const { protection: model } = useServices();
  const setup = model.passkeySetup.value;
  if (!setup) return null;
  const waiting = Boolean(setup.recoveryCodes) && !model.saved.value;
  return (
    <form
      class="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        void pressed.press("create-key", () => model.finishPasskey());
      }}
    >
      <h2 class="text-base font-semibold">Create your passkey or security key</h2>
      {setup.recoveryCodes ? (
        <RecoveryCodes
          codes={setup.recoveryCodes}
          saved={model.saved.value}
          setSaved={(value) => (model.saved.value = value)}
        />
      ) : null}
      <TextField
        label="Name, such as the device it lives on"
        value={model.passkeyName}
        autoComplete="off"
        disabled={disabled}
      />
      <p class="text-sm text-muted">
        Your browser asks for your fingerprint, face, device PIN or security key next.
      </p>
      <div class="flex flex-wrap gap-3">
        <Button
          type="submit"
          busy={pressed.busy("create-key", model.busy.value)}
          disabled={disabled || waiting}
        >
          Create passkey
        </Button>
        <Button variant="ghost" disabled={model.busy.value} onClick={() => model.cancelPasskey()}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function Passkeys({ disabled, pressed }: { disabled: boolean; pressed: Pressed }) {
  const { protection: model, session } = useServices();
  const security = session.protection.value,
    keys = model.passkeys.value,
    setup = model.passkeySetup.value;
  const removing = useSignal<string | null>(null),
    renaming = useSignal<string | null>(null),
    name = useSignal("");
  const running = (key: string) => pressed.busy(key, model.busy.value);
  // Without an authenticator app the last key is the account's only protection.
  const onlyFactor = security?.authenticatorApp === false && (security.passkeys ?? 0) <= 1;
  const removingKey = keys.find((item) => item.id === removing.value);
  return (
    <div class="flex flex-col gap-3 border-t border-line pt-5">
      <h2 class="text-base font-semibold">Passkeys and security keys</h2>
      <p class="text-sm text-muted">
        A passkey signs you in with your fingerprint, face or device PIN, without a password. A
        security key works as your second step.
      </p>
      {security?.passkeyReview ? (
        // Keys survive a password reset and a sign-out of every session.
        <div class="flex flex-col items-start gap-3 rounded-card border border-line p-4">
          <p class="text-sm">
            Your password or sessions changed. Passkeys and security keys keep working after that.
            Check that every key below is yours and remove any you don't recognize.
          </p>
          <Button
            variant="secondary"
            busy={running("review-keys")}
            disabled={disabled}
            onClick={() => void pressed.press("review-keys", () => model.confirmPasskeyReview())}
          >
            These are all mine
          </Button>
        </div>
      ) : null}
      {keys.length ? (
        <ul class="divide-y divide-line" aria-label="Passkeys and security keys">
          {keys.map((item) => (
            <li
              key={item.id}
              class="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"
            >
              {renaming.value === item.id ? (
                <form
                  class="flex w-full flex-wrap items-end gap-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const next = name.value.trim();
                    if (!next) return;
                    void pressed
                      .press(`rename-key:${item.id}`, () => model.renamePasskey(item.id, next))
                      .then((ok) => {
                        if (ok) renaming.value = null;
                      });
                  }}
                >
                  <TextField label="Name" value={name} autoComplete="off" />
                  <Button
                    type="submit"
                    variant="secondary"
                    busy={running(`rename-key:${item.id}`)}
                    disabled={disabled}
                  >
                    Save
                  </Button>
                  <Button variant="ghost" onClick={() => (renaming.value = null)}>
                    Cancel
                  </Button>
                </form>
              ) : (
                <>
                  <span>
                    {item.name}
                    <br />
                    <span class="text-muted">
                      {item.synced
                        ? "Synced passkey"
                        : item.signsIn
                          ? "Passkey on one device or key"
                          : "Security key, second step only"}
                      {" · "}
                      {item.lastUsedAt
                        ? `Last used ${new Date(item.lastUsedAt).toLocaleDateString()}`
                        : `Added ${new Date(item.createdAt).toLocaleDateString()}`}
                    </span>
                  </span>
                  <span class="flex flex-wrap gap-1">
                    <Button
                      variant="ghost"
                      disabled={disabled}
                      onClick={() => {
                        name.value = item.name;
                        renaming.value = item.id;
                      }}
                    >
                      Rename
                    </Button>
                    <Button
                      variant="danger"
                      disabled={disabled || onlyFactor}
                      onClick={() => (removing.value = item.id)}
                    >
                      Remove
                    </Button>
                  </span>
                </>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p class="text-sm text-muted" role="status">
          {model.passkeysLoaded.value || !(security?.passkeys ?? 0)
            ? "None added yet."
            : "Loading…"}
        </p>
      )}
      {onlyFactor && keys.length ? (
        <p class="text-sm text-muted">
          This key is your only sign-in protection. Add another key or an authenticator app before
          removing it.
        </p>
      ) : null}
      {model.passkeysAvailable.value || setup ? (
        <PasskeyAdd label="Add a passkey or security key" disabled={disabled} pressed={pressed} />
      ) : (
        <p class="text-sm text-muted">This browser can't create passkeys or use security keys.</p>
      )}
      {removingKey ? (
        <ConfirmationDialog
          title={`Remove ${removingKey.name}?`}
          confirmLabel="Remove and sign out other sessions"
          cancelLabel="Keep"
          busy={running(`remove-key:${removingKey.id}`)}
          disabled={disabled}
          error={model.error.value}
          confirm={() =>
            void pressed
              .press(`remove-key:${removingKey.id}`, () => model.removePasskey(removingKey.id))
              .then(() => {
                // Removed keys leave the list; a failure keeps the dialog with its error.
                if (!model.error.peek() && removing.peek() === removingKey.id)
                  removing.value = null;
              })
          }
          cancel={() => (removing.value = null)}
        >
          <p>It stops signing you in, and your other sessions are signed out.</p>
        </ConfirmationDialog>
      ) : null}
    </div>
  );
}

function AccountName({ disabled }: { disabled: boolean }) {
  const { api, session } = useServices();
  const model = useModel(() => new AccountNameModel(api, session));
  const busy = model.busy.value;
  return (
    <form
      class="flex flex-col gap-3 border-t border-line pt-5"
      onSubmit={(event) => {
        event.preventDefault();
        void model.save();
      }}
    >
      <h2 class="text-base font-semibold">Your name</h2>
      <TextField
        label="Name"
        labelHidden
        value={model.name}
        autoComplete="name"
        disabled={disabled || busy}
        error={model.error.value ?? undefined}
      />
      <div>
        <Button
          type="submit"
          variant="secondary"
          disabled={disabled || busy || !model.changed.value}
          busy={busy}
        >
          Save name
        </Button>
      </div>
      {model.saved.value ? <Notice>Saved.</Notice> : null}
    </form>
  );
}

function saveDataExport(document: DataExport) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(document, null, 2) + "\n"], { type: "application/json" }),
  );
  const link = window.document.createElement("a");
  link.href = url;
  link.download = dataExportFileName(document);
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function DownloadData({ disabled }: { disabled: boolean }) {
  const { api, session } = useServices();
  const model = useModel(() => new DataExportModel(api, session));
  const busy = model.busy.value;
  return (
    <div class="flex flex-col gap-3 border-t border-line pt-5">
      <h2 class="text-base font-semibold">Your data</h2>
      <p class="text-sm text-muted">
        Download your account, sessions, workspaces and this workspace&rsquo;s calendar, tasks,
        categories and settings as one file. Mail is exported from{" "}
        <a class="text-accent underline" href="/app/mail-transfer">
          Mail transfer
        </a>
        .
      </p>
      <div>
        <Button
          variant="secondary"
          disabled={disabled || busy}
          busy={busy}
          onClick={() => void model.download(saveDataExport)}
        >
          Download your data
        </Button>
      </div>
      {model.saved.value ? <Notice>Downloaded.</Notice> : null}
      {model.error.value ? <Alert>{model.error.value}</Alert> : null}
    </div>
  );
}

function DeleteAccount({ disabled }: { disabled: boolean }) {
  const { api, session } = useServices(),
    { route } = useLocation();
  const model = useModel(() => new AccountDeletionModel(api, session));
  const preview = model.preview.value,
    busy = model.busy.value;
  return (
    <div class="flex flex-col gap-3 border-t border-line pt-5">
      <h2 class="text-base font-semibold">Delete account</h2>
      {!preview ? (
        <>
          <p class="text-sm text-muted">
            Permanently delete your account, its sign-in methods and agent access, and every
            workspace only you belong to.
          </p>
          <div>
            <Button
              variant="secondary"
              disabled={disabled || busy}
              busy={busy}
              onClick={() => void model.load()}
            >
              Review account deletion
            </Button>
          </div>
        </>
      ) : (
        <form
          class="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void model.submit().then((ok) => {
              if (ok) route("/sign-in", true);
            });
          }}
        >
          <ul aria-label="Workspaces" class="divide-y divide-line text-sm">
            {preview.workspaces.map((item) => (
              <li key={item.id} class="py-2">
                <span class="font-medium">{item.name}</span>
                <br />
                <span class={item.outcome === "blocked" ? "text-danger" : "text-muted"}>
                  {accountDeletionOutcome(item)}
                </span>
              </li>
            ))}
          </ul>
          <p class="text-sm text-muted">
            This cannot be undone. Export anything you want to keep first. Service backups keep
            deleted data until they rotate out.
          </p>
          {preview.passwordAvailable ? (
            <TextField
              label="Current password"
              type="password"
              autoComplete="current-password"
              value={model.password}
              disabled={disabled || busy}
            />
          ) : (
            <p class="text-sm text-muted">
              Your account signs in with SSO. Sign out, sign in again, then delete within 10
              minutes.
            </p>
          )}
          <TextField
            label={`Type ${session.user.value?.email ?? "your email"} to confirm`}
            value={model.confirmation}
            autoComplete="off"
            disabled={disabled || busy}
          />
          {model.error.value ? <Alert>{model.error.value}</Alert> : null}
          <div class="flex flex-wrap gap-3">
            <Button
              type="submit"
              variant="danger"
              busy={busy}
              disabled={disabled || !model.canDelete.value}
            >
              Delete account forever
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => model.reset()}>
              Keep account
            </Button>
          </div>
        </form>
      )}
      {!preview && model.error.value ? <Alert>{model.error.value}</Alert> : null}
    </div>
  );
}

function RecoveryCodes({
  codes,
  saved,
  setSaved,
}: {
  codes: string[];
  saved: boolean;
  setSaved(value: boolean): void;
}) {
  return (
    <div class="flex flex-col items-start gap-3">
      <h2 class="text-base font-semibold">Save your recovery codes offline</h2>
      <p class="text-sm text-muted">
        Each code works once. Keep these outside your mailbox so you can get back in if you lose
        your authenticator, passkey or security key.
      </p>
      <ul aria-label="Offline recovery codes" class="grid w-full gap-2 sm:grid-cols-2">
        {codes.map((item) => (
          <li key={item} class="rounded-control bg-canvas p-2 text-sm break-all select-all">
            <code>{item}</code>
          </li>
        ))}
      </ul>
      <Button variant="secondary" onClick={() => downloadCodes(codes)}>
        Download recovery codes
      </Button>
      <label class="flex min-h-11 items-center gap-3 text-sm">
        <input
          type="checkbox"
          checked={saved}
          onChange={(event) => setSaved(event.currentTarget.checked)}
        />
        I saved these codes somewhere safe
      </label>
    </div>
  );
}
