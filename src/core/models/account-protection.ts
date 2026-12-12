import { batch, computed, createModel, effect, signal } from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import * as c from "../contracts/account-security.ts";
import type { ProtectedAction } from "../auth/action-proof-fetch.ts";
import type { SessionModel } from "./session.ts";
import type { SsoPort } from "./login-flow.ts";
import type { PasskeyPort } from "../auth/passkey-port.ts";
import type { z } from "zod";

type Enrollment = z.output<typeof c.startAccountEnrollment.response>;
type AccountSession = z.output<typeof c.accountSessionSchema>;
type PasskeySetup = z.output<typeof c.startPasskeyRegistration.response>;
const noPasskeys = () =>
  new ApiError(400, "passkeys_unavailable", "This browser cannot use passkeys or security keys.");
const cancelled = () =>
  new ApiError(400, "action_cancelled", "Action cancelled. Nothing was changed.");
const validCode = (value: string) => /^\d{6}$/.test(value);
export function protectedActionLabel(path: string) {
  if (path.startsWith("/api/account/deletion")) return "Delete account";
  if (/^\/api\/mail\/[^/]+\/invoice-facts(?:\?|$)/.test(path)) return "Analyze invoice facts";
  if (/^\/api\/mail\/[^/]+\/details(?:\?|$)/.test(path)) return "Analyze mail facts";
  if (path.includes("forward")) return "Change forwarding";
  if (path.includes("notion")) return "Change Notion access";
  if (path.includes("export") || path.includes("backup")) return "Export private data";
  if (path.includes("organization") || path.includes("invitation")) return "Change account access";
  if (path.includes("consent") || path.includes("agents")) return "Change agent access";
  if (path.includes("domain")) return "Change domain settings";
  return "Change account security";
}

/** App-lifetime private ceremony state; secrets never enter durable storage. */
export const AccountProtectionModel = createModel(
  (
    api: ApiClient,
    session: SessionModel,
    sso?: SsoPort,
    verificationCallback?: string,
    passkeyPort?: PasskeyPort,
  ) => {
    const password = signal(""),
      code = signal(""),
      recoveryCode = signal(""),
      actionCode = signal("");
    const saved = signal(false),
      enrollment = signal<Enrollment | null>(null),
      recoveryCodes = signal<string[]>([]);
    const usingRecovery = signal(false),
      busy = signal(false),
      error = signal<string | null>(null);
    const replacing = signal(false);
    // Passkeys and security keys (ADR 0234). `passkeySetup` holds an issued
    // challenge (and, for a first factor, its recovery codes) until the person
    // names the key and their device creates it.
    const passkeys = signal<c.AccountPasskey[]>([]),
      passkeysLoaded = signal(false),
      passkeySetup = signal<PasskeySetup | null>(null),
      passkeyName = signal("");
    const notice = signal(""),
      needsRefresh = signal(false),
      sessions = signal<AccountSession[]>([]),
      sessionsLoaded = signal(false);
    const pendingAction = signal<ProtectedAction | null>(null),
      actionBusy = signal(false),
      actionError = signal<string | null>(null);
    let generation = 0,
      controller: AbortController | null = null;
    let authorization: {
      account: string;
      revision: number;
      controller: AbortController;
      cleanup(): void;
    } | null = null;
    let action: {
      account: string;
      revision: number;
      controller: AbortController;
      resolve(proof: string): void;
      reject(error: unknown): void;
      cleanup(): void;
    } | null = null;
    function clearSecrets() {
      batch(() => {
        password.value = "";
        code.value = "";
        recoveryCode.value = "";
        actionCode.value = "";
        enrollment.value = null;
        recoveryCodes.value = [];
        saved.value = false;
        passkeySetup.value = null;
        passkeyName.value = "";
      });
    }
    function cancelAction() {
      const old = action;
      const preflight = authorization;
      authorization = null;
      preflight?.controller.abort();
      preflight?.cleanup();
      action = null;
      old?.controller.abort();
      old?.cleanup();
      batch(() => {
        pendingAction.value = null;
        actionCode.value = "";
        actionBusy.value = false;
        actionError.value = null;
      });
      old?.reject(cancelled());
    }
    function stop() {
      generation++;
      controller?.abort();
      controller = null;
      cancelAction();
      clearSecrets();
      busy.value = false;
    }
    function suspendInputs() {
      const uncertain = busy.peek();
      generation++;
      controller?.abort();
      controller = null;
      cancelAction();
      batch(() => {
        password.value = "";
        code.value = "";
        recoveryCode.value = "";
        busy.value = false;
      });
      if (uncertain) needsRefresh.value = true;
    }
    function leave() {
      const uncertain = busy.peek();
      stop();
      replacing.value = false;
      if (uncertain) needsRefresh.value = true;
    }
    let identity: string | null = null;
    effect(() => {
      const account = session.primaryUser.value?.id ?? null,
        revision = session.revision.value,
        pending = session.pending.value,
        security = session.protection.value;
      if (identity !== account) {
        identity = account;
        stop();
        sessions.value = [];
        sessionsLoaded.value = false;
        passkeys.value = [];
        passkeysLoaded.value = false;
        usingRecovery.value = false;
        replacing.value = false;
        needsRefresh.value = false;
        error.value = null;
        notice.value = "";
      } else if (pending) suspendInputs();
      else if (
        security &&
        (!security.pendingEnrollment || security.operatorRecoveryRequired) &&
        enrollment.peek()
      ) {
        clearSecrets();
      }
      if (action && (action.account !== account || action.revision !== revision)) cancelAction();
      if (
        authorization &&
        (authorization.account !== account || authorization.revision !== revision)
      )
        cancelAction();
    });
    effect(() => () => stop());

    async function operation(work: (signal: AbortSignal) => Promise<void>, allowAssured = false) {
      const account = session.primaryUser.peek()?.id,
        security = session.protection.peek();
      if (
        !account ||
        !security ||
        security.operatorRecoveryRequired ||
        busy.peek() ||
        needsRefresh.peek() ||
        (!allowAssured && session.status.peek() === "signed-in")
      )
        return false;
      const version = ++generation,
        request = new AbortController();
      controller = request;
      busy.value = true;
      error.value = null;
      notice.value = "";
      try {
        await work(request.signal);
        return (
          !request.signal.aborted &&
          version === generation &&
          account === session.primaryUser.peek()?.id
        );
      } catch (caught) {
        if (!request.signal.aborted && version === generation) {
          error.value = errorMessage(caught);
          if (
            !(caught instanceof ApiError) ||
            caught.status === 0 ||
            caught.status >= 500 ||
            caught.status === 409
          ) {
            needsRefresh.value = true;
            notice.value =
              "Check account security before trying again. The previous request may have finished.";
          }
        }
        return false;
      } finally {
        if (version === generation) {
          password.value = "";
          code.value = "";
          recoveryCode.value = "";
          busy.value = false;
        }
      }
    }
    async function ceremony(
      work: (signal: AbortSignal) => Promise<c.AccountSecurityStatus>,
      allowAssured = false,
      finishReplacement = false,
    ) {
      const account = session.primaryUser.peek()?.id,
        revision = session.revision.peek();
      return operation(async (signal) => {
        const result = await work(signal);
        batch(() => {
          if (signal.aborted || !account || !session.acceptProtection(result, account, revision))
            return;
          if (result.state === "assured" || result.state === "recovery-required") clearSecrets();
          if (finishReplacement) replacing.value = false;
          usingRecovery.value = false;
          busy.value = false;
        });
      }, allowAssured);
    }
    function enrollmentAllowed(security: c.AccountSecurityStatus | null, replacement: boolean) {
      if (!security?.primaryReady || security.operatorRecoveryRequired) return false;
      if (security.state === "recovery-required") return security.repairReady === true;
      return (
        security.state === "setup-required" ||
        (replacement && ["assured", "unenrolled"].includes(security.state))
      );
    }
    async function refresh() {
      stop();
      error.value = null;
      notice.value = "";
      const ok = await session.refresh({ fresh: true });
      needsRefresh.value = !ok;
      return ok;
    }
    /** The second step, or approval of one action, with one of the account's keys. */
    async function passkeyProof(signal: AbortSignal, target?: ProtectedAction | "add-key") {
      if (!passkeyPort?.available()) throw noPasskeys();
      const start = await api.call(c.startPasskeyAssertion, {
        body: target === "add-key" ? { purpose: target } : target ? { action: target } : {},
        signal,
      });
      return {
        challengeId: start.challengeId,
        credential: await passkeyPort.get(start.options, signal),
      };
    }
    function actionCurrent(pending: NonNullable<typeof action>, signal?: AbortSignal) {
      return (
        action === pending &&
        !signal?.aborted &&
        session.user.peek()?.id === pending.account &&
        session.revision.peek() === pending.revision &&
        !session.pending.peek()
      );
    }
    type ActionProof =
      | { code: string }
      | { passkey: { challengeId: string; credential: c.PasskeyAssertion } };
    async function approveAction(proof: () => Promise<ActionProof>) {
      const pending = action,
        target = pendingAction.peek();
      if (!pending || !target || actionBusy.peek()) return false;
      actionBusy.value = true;
      actionError.value = null;
      try {
        const result = await api.call(c.authorizeAccountAction, {
          body: { ...target, ...(await proof()) },
          signal: pending.controller.signal,
        });
        if (!actionCurrent(pending)) return false;
        action = null;
        pending.cleanup();
        batch(() => {
          pendingAction.value = null;
          actionCode.value = "";
          actionBusy.value = false;
        });
        pending.resolve(result.proofId);
        return true;
      } catch (caught) {
        if (actionCurrent(pending)) actionError.value = errorMessage(caught);
        return false;
      } finally {
        if (action === pending) {
          actionCode.value = "";
          actionBusy.value = false;
        }
      }
    }
    return {
      password,
      code,
      recoveryCode,
      actionCode,
      saved,
      enrollment,
      recoveryCodes,
      usingRecovery,
      replacing,
      busy,
      error,
      notice,
      needsRefresh,
      sessions,
      sessionsLoaded,
      passkeys,
      passkeysLoaded,
      passkeySetup,
      passkeyName,
      /** This device can create or use a passkey or security key. */
      passkeysAvailable: computed(() => Boolean(passkeyPort?.available())),
      pendingAction,
      actionBusy,
      actionError,
      actionLabel: computed(() =>
        pendingAction.value
          ? protectedActionLabel(pendingAction.value.path)
          : "Confirm your action",
      ),
      canEnroll: computed(() =>
        Boolean(
          enrollmentAllowed(session.protection.value, replacing.value) &&
          !busy.value &&
          !needsRefresh.value,
        ),
      ),
      refresh,
      cancel() {
        stop();
        replacing.value = false;
        needsRefresh.value = true;
        notice.value = "Check account security to continue.";
      },
      startReplacement() {
        if (
          !session.user.peek() ||
          !session.protection.peek()?.enrolled ||
          busy.peek() ||
          needsRefresh.peek()
        )
          return false;
        clearSecrets();
        replacing.value = true;
        error.value = null;
        notice.value =
          "Your current authenticator keeps working until the replacement is verified.";
        return true;
      },
      /** Optional first setup from a signed-in, unenrolled account (ADR 0171). */
      startSetup() {
        const security = session.protection.peek();
        if (
          !session.user.peek() ||
          security?.state !== "unenrolled" ||
          busy.peek() ||
          needsRefresh.peek()
        )
          return false;
        clearSecrets();
        replacing.value = true;
        error.value = null;
        notice.value = "";
        return true;
      },
      /** Leaves optional setup before any key was issued; started setups use `cancel`. */
      dismissSetup() {
        if (busy.peek() || enrollment.peek()) {
          stop();
          replacing.value = false;
          needsRefresh.value = true;
          notice.value = "Check account security to continue.";
          return;
        }
        clearSecrets();
        replacing.value = false;
        error.value = null;
        notice.value = "";
      },
      clearSecretMaterial: leave,
      suspendInputs,
      cancelAction,
      async sendVerification() {
        if (!verificationCallback) {
          error.value = "Request a new verification link from the sign-in page.";
          return false;
        }
        const revision = session.revision.peek();
        return operation(async (signal) => {
          const sent = await session.sendVerification(verificationCallback, { signal });
          if (sent && !signal.aborted && revision === session.revision.peek())
            notice.value = "Verification link sent. Open it, then refresh account security.";
        });
      },
      /** `signedIn`: confirming again inside a signed-in session, before a change. */
      async verifyPrimary(signedIn = replacing.peek()) {
        const value = password.peek();
        if (!value) {
          error.value = "Enter your password.";
          return false;
        }
        return ceremony(
          (signal) => api.call(c.verifyAccountPrimary, { body: { password: value }, signal }),
          signedIn,
        );
      },
      async primarySso(callback: string) {
        let destination: string | null = null;
        const email = session.primaryUser.peek()?.email;
        if (!sso || !email) {
          error.value =
            "Use your organization's sign-in page to confirm your identity, then return here.";
          return null;
        }
        const ok = await operation(async (signal) => {
          destination = await sso.signIn(email, callback, { signal });
        }, replacing.peek());
        return ok ? destination : null;
      },
      async startEnrollment() {
        if (!enrollmentAllowed(session.protection.peek(), replacing.peek())) return false;
        const revision = session.revision.peek();
        clearSecrets();
        return operation(async (signal) => {
          const result = await api.call(c.startAccountEnrollment, { signal });
          if (signal.aborted || revision !== session.revision.peek()) return;
          enrollment.value = result;
          saved.value = false;
        }, replacing.peek());
      },
      async confirmEnrollment() {
        if (!enrollmentAllowed(session.protection.peek(), replacing.peek())) return false;
        const current = enrollment.peek(),
          value = code.peek();
        if (!current || !saved.peek() || !validCode(value)) {
          error.value = "Save your recovery codes and enter the six-digit authenticator code.";
          return false;
        }
        return ceremony(
          (signal) =>
            api.call(c.confirmAccountEnrollment, {
              body: { enrollmentId: current.enrollmentId, code: value, recoverySaved: true },
              signal,
            }),
          replacing.peek(),
          true,
        );
      },
      async verifyFactor() {
        if (session.protection.peek()?.state === "recovery-required") {
          code.value = "";
          error.value =
            "Account recovery requires a replacement authenticator. Use an unused recovery code to continue.";
          return false;
        }
        const value = code.peek();
        if (!validCode(value)) {
          error.value = "Enter the six-digit authenticator code.";
          return false;
        }
        return ceremony((signal) =>
          api.call(c.verifyAccountFactor, { body: { code: value }, signal }),
        );
      },
      /** A passkey or security key instead of the authenticator code. In a signed-in
       * session a key that verifies its user also confirms the person again. */
      async verifyFactorWithPasskey(signedIn = false) {
        if (session.protection.peek()?.state === "recovery-required") {
          error.value =
            "Account recovery requires replacement. Use an unused recovery code to continue.";
          return false;
        }
        return ceremony(
          async (signal) =>
            api.call(c.verifyAccountFactor, {
              body: { passkey: await passkeyProof(signal) },
              signal,
            }),
          signedIn,
        );
      },
      async loadPasskeys() {
        const revision = session.revision.peek();
        return operation(async (signal) => {
          const result = await api.call(c.listAccountPasskeys, { signal });
          if (!signal.aborted && revision === session.revision.peek()) {
            passkeys.value = result.passkeys;
            passkeysLoaded.value = true;
          }
        }, true);
      },
      /**
       * First step of adding a key: the approval. Every add carries a proof made
       * for it, never an earlier sign-in or approval (ADR 0234): the password for
       * an account without sign-in protection (the server then also issues the
       * recovery codes), otherwise a new authenticator code or an existing key.
       * Nothing is created on the device until this succeeds.
       */
      async startPasskey(proof: "password" | "code" | "passkey") {
        if (!passkeyPort?.available()) {
          error.value = noPasskeys().message;
          return false;
        }
        const secret = proof === "password" ? password.peek() : code.peek();
        if (proof === "password" && !secret) {
          error.value = "Enter your password.";
          return false;
        }
        if (proof === "code" && !validCode(secret)) {
          error.value = "Enter the six-digit authenticator code.";
          return false;
        }
        const revision = session.revision.peek();
        return operation(async (signal) => {
          const body =
            proof === "password"
              ? { password: secret }
              : proof === "code"
                ? { code: secret }
                : { passkey: await passkeyProof(signal, "add-key") };
          const result = await api.call(c.startPasskeyRegistration, { body, signal });
          if (signal.aborted || revision !== session.revision.peek()) return;
          passkeySetup.value = result;
          saved.value = false;
        }, true);
      },
      cancelPasskey() {
        if (busy.peek()) return;
        clearSecrets();
        error.value = null;
      },
      /** Second step, after every approval: the device creates the key and the
       * server stores its public half. A dismissed device prompt keeps the
       * approval for another try; a server refusal spends it, so setup starts
       * over instead of creating a second key the server would never hold. */
      async finishPasskey() {
        const setup = passkeySetup.peek(),
          name = passkeyName.peek().trim() || "Passkey";
        if (!setup || !passkeyPort) return false;
        if (setup.recoveryCodes && !saved.peek()) {
          error.value = "Save your recovery codes before creating the passkey.";
          return false;
        }
        return ceremony(
          async (signal) => {
            const credential = await passkeyPort.create(setup.options, signal);
            try {
              const result = await api.call(c.finishPasskeyRegistration, {
                body: {
                  challengeId: setup.challengeId,
                  name,
                  credential,
                  ...(setup.recoveryCodes ? { recoverySaved: true as const } : {}),
                },
                signal,
              });
              if (!signal.aborted) {
                passkeys.value = [
                  ...passkeys.peek().filter((item) => item.id !== result.passkey.id),
                  result.passkey,
                ];
                clearSecrets();
              }
              return result.status;
            } catch (caught) {
              // The challenge is spent: never offer this setup again.
              if (!signal.aborted) clearSecrets();
              throw caught;
            }
          },
          true,
          true,
        );
      },
      /** "These are all mine", after a password or session change (ADR 0234). */
      async confirmPasskeyReview() {
        return ceremony((signal) => api.call(c.confirmPasskeyReview, { signal }), true);
      },
      async renamePasskey(id: string, name: string) {
        const revision = session.revision.peek();
        return operation(async (signal) => {
          const result = await api.call(c.renameAccountPasskey, {
            params: { id },
            body: { name },
            signal,
          });
          if (signal.aborted || revision !== session.revision.peek()) return;
          passkeys.value = passkeys.peek().map((item) => (item.id === id ? result.passkey : item));
        }, true);
      },
      async removePasskey(id: string) {
        return ceremony(async (signal) => {
          const result = await api.call(c.removeAccountPasskey, { params: { id }, signal });
          if (!signal.aborted) {
            passkeys.value = passkeys.peek().filter((item) => item.id !== id);
            notice.value = "Removed. Other sessions were signed out.";
          }
          return result.status;
        }, true);
      },
      async recoverFactor() {
        const value = recoveryCode.peek().trim();
        if (value.length < 8) {
          error.value = "Enter one of your offline recovery codes.";
          return false;
        }
        return ceremony(async (signal) => {
          const result = await api.call(c.recoverAccountFactor, { body: { code: value }, signal });
          if (result.state !== "recovery-required")
            throw new ApiError(
              502,
              "contract_mismatch",
              "Could not confirm restricted account recovery.",
            );
          return result;
        });
      },
      async loadSessions() {
        const revision = session.revision.peek();
        return operation(async (signal) => {
          const result = await api.call(c.listAccountSessions, { signal });
          if (!signal.aborted && revision === session.revision.peek()) {
            sessions.value = result.sessions;
            sessionsLoaded.value = true;
          }
        }, true);
      },
      async revokeSession(id: string) {
        const revision = session.revision.peek();
        const own = sessions.peek().find((item) => item.id === id)?.current;
        return operation(async (signal) => {
          await api.call(c.revokeAccountSession, { params: { id }, signal });
          if (signal.aborted || revision !== session.revision.peek()) return;
          if (own) session.expire("signed-out");
          else {
            sessions.value = sessions.peek().filter((item) => item.id !== id);
            notice.value = "Session revoked.";
          }
        }, true);
      },
      async revokeAll() {
        const revision = session.revision.peek();
        return operation(async (signal) => {
          await api.call(c.revokeAccountSessions, { signal });
          if (!signal.aborted && revision === session.revision.peek()) session.expire("signed-out");
        }, true);
      },
      async regenerateRecoveryCodes() {
        const account = session.primaryUser.peek()?.id,
          revision = session.revision.peek();
        return operation(async (signal) => {
          const result = await api.call(c.regenerateAccountRecoveryCodes, { signal });
          if (
            signal.aborted ||
            !account ||
            !session.acceptProtection(result.status, account, revision)
          )
            return;
          recoveryCodes.value = result.recoveryCodes;
          saved.value = false;
          notice.value = "Save these codes offline. Your previous recovery codes no longer work.";
        }, true);
      },
      acknowledgeRecoveryCodes() {
        if (!saved.peek()) return false;
        recoveryCodes.value = [];
        saved.value = false;
        notice.value = "Recovery codes saved.";
        return true;
      },
      async requestActionProof(target: ProtectedAction, signal?: AbortSignal): Promise<string> {
        if (
          authorization ||
          action ||
          !session.user.peek() ||
          session.pending.peek() ||
          signal?.aborted
        )
          throw cancelled();
        const account = session.user.peek()!.id,
          revision = session.revision.peek(),
          version = generation;
        const frozenTarget = { ...target };
        const request = new AbortController();
        const abort = () => {
          if (authorization === scope) cancelAction();
          else request.abort();
        };
        const scope = {
          account,
          revision,
          controller: request,
          cleanup: () => signal?.removeEventListener("abort", abort),
        };
        authorization = scope;
        signal?.addEventListener("abort", abort, { once: true });
        try {
          try {
            const result = await api.call(c.authorizeAccountAction, {
              body: frozenTarget,
              signal: request.signal,
            });
            if (
              request.signal.aborted ||
              version !== generation ||
              account !== session.user.peek()?.id ||
              revision !== session.revision.peek()
            )
              throw cancelled();
            return result.proofId;
          } catch (caught) {
            if (!(caught instanceof ApiError) || caught.code !== "mfa_step_up_required")
              throw caught;
          }
          if (
            request.signal.aborted ||
            version !== generation ||
            account !== session.user.peek()?.id ||
            revision !== session.revision.peek()
          )
            throw cancelled();
          return await new Promise<string>((resolve, reject) => {
            action = {
              account,
              revision,
              controller: request,
              resolve,
              reject,
              cleanup: scope.cleanup,
            };
            batch(() => {
              pendingAction.value = frozenTarget;
              actionCode.value = "";
              actionError.value = null;
            });
            if (request.signal.aborted) cancelAction();
          });
        } finally {
          scope.cleanup();
          if (authorization === scope) authorization = null;
        }
      },
      async confirmAction() {
        const value = actionCode.peek();
        if (!action || actionBusy.peek()) return false;
        if (!validCode(value)) {
          actionError.value = "Enter the six-digit authenticator code.";
          return false;
        }
        return approveAction(async () => ({ code: value }));
      },
      /** Approves the pending action with a passkey or security key. The
       * challenge names that exact action. */
      async confirmActionWithPasskey() {
        const pending = action,
          target = pendingAction.peek();
        if (!pending || !target || actionBusy.peek()) return false;
        return approveAction(async () => ({
          passkey: await passkeyProof(pending.controller.signal, target),
        }));
      },
    };
  },
);
export type AccountProtectionModel = InstanceType<typeof AccountProtectionModel>;
