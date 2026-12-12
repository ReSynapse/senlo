import { batch, computed, createModel, effect, signal } from "@preact/signals-core";
import { errorMessage } from "../api/client.ts";
import type { AuthPort, AuthRequestOptions } from "../auth/port.ts";
import type { SessionUser, SignInInput, SignUpInput } from "../contracts/session.ts";
import type { AccountSecurityStatus } from "../contracts/account-security.ts";

/** "unavailable": the session check itself failed (offline, 5xx); retry with refresh(). */
export type SessionStatus =
  | "unknown"
  | "unavailable"
  | "signed-out"
  | "signed-in"
  | "setup-required"
  | "challenge-required"
  | "recovery-required";

/**
 * App-wide session state. Create one per app (web: in main.tsx; Expo: in the
 * root layout) and share it through context; forms call its actions.
 */
/** Device-local private state (draft, send-intent and event-save recovery) that
 * must not outlive an explicit sign-out or account deletion. Platforms pass their
 * existing storage ports. */
export interface SignOutClearable {
  clear?(): void;
}
/** Why the server-side session ended. "rejected" (an API 401) may be a timeout
 * the user returns from, so device recovery stays; the others are definitive. */
export type SessionEnd = "rejected" | "signed-out" | "deleted";
export const SessionModel = createModel(
  (
    auth: AuthPort,
    readProtection?: (request?: AuthRequestOptions) => Promise<AccountSecurityStatus>,
    signOutClears: readonly SignOutClearable[] = [],
  ) => {
    const user = signal<SessionUser | null>(null);
    const primaryUser = signal<SessionUser | null>(null);
    const protection = signal<AccountSecurityStatus | null>(null);
    const status = signal<SessionStatus>("unknown");
    const pending = signal(false),
      pendingRead = signal(false);
    const error = signal<string | null>(null);
    const notice = signal<string | null>(null);

    const revision = signal(0);
    let generation = 0;
    function clearDevice() {
      for (const store of signOutClears)
        try {
          store.clear?.();
        } catch {
          // An unavailable store cannot be repaired here; the session still ends.
        }
    }
    function settle(next: SessionUser | null, security: AccountSecurityStatus | null = null) {
      batch(() => {
        primaryUser.value = next;
        protection.value = security;
        const assured =
          !readProtection ||
          Boolean(
            security &&
            !security.operatorRecoveryRequired &&
            (security.state === "assured" ||
              (security.state === "unenrolled" && !security.mandatory)),
          );
        user.value = next && assured ? next : null;
        status.value = !next
          ? "signed-out"
          : assured
            ? "signed-in"
            : security?.state === "setup-required"
              ? "setup-required"
              : security?.state === "recovery-required"
                ? "recovery-required"
                : "challenge-required";
      });
    }
    effect(() => () => {
      generation++;
      revision.value++;
      pending.value = false;
      pendingRead.value = false;
    });

    async function run(
      task: () => Promise<SessionUser | null>,
      request?: AuthRequestOptions,
      options?: {
        credential?: boolean;
        noticeOnEmpty?: string;
        read?: boolean;
        expectSession?: boolean;
      },
    ): Promise<boolean> {
      if (request?.signal?.aborted) return false;
      const version = ++generation;
      // Keep the initiating credential form mounted until authority settles.
      // Initial/restored-session reads must still use the closed unknown gate.
      const signedOutCredential = options?.credential && status.peek() === "signed-out";
      let readingProtection = false;
      batch(() => {
        revision.value++;
        pendingRead.value = options?.read === true;
        pending.value = true;
        error.value = null;
        notice.value = null;
        if (readProtection) {
          user.value = null;
          protection.value = null;
          if (!signedOutCredential) status.value = "unknown";
        }
      });
      const cancel = () => {
        if (version !== generation) return;
        generation++;
        batch(() => {
          revision.value++;
          pending.value = false;
          pendingRead.value = false;
        });
      };
      request?.signal?.addEventListener("abort", cancel, { once: true });
      // A session read and its protection read carry the same cookie, so a
      // start-up read that expects a session starts both at once; a signed-out
      // answer discards the protection one. Credential actions change the
      // cookie, and foreground reconciliations read protection once per session.
      const early =
        options?.read && options.expectSession && !request?.fresh && readProtection
          ? readProtection(request).then(
              (value) => ({ value }),
              (error: unknown) => ({ error }),
            )
          : null;
      try {
        const next = await task();
        if (version !== generation || request?.signal?.aborted) return false;
        readingProtection = Boolean(next && readProtection);
        const security =
          next && readProtection
            ? early
              ? await early.then((read) => {
                  if ("error" in read) throw read.error;
                  return read.value;
                })
              : await readProtection(request)
            : null;
        if (version !== generation || request?.signal?.aborted) return false;
        settle(next, security);
        if (!next && options?.noticeOnEmpty) notice.value = options.noticeOnEmpty;
        return true;
      } catch (caught) {
        if (version !== generation || request?.signal?.aborted) return false;
        error.value = errorMessage(caught);
        if (readProtection)
          batch(() => {
            user.value = null;
            protection.value = null;
            status.value = signedOutCredential && !readingProtection ? "signed-out" : "unavailable";
          });
        return false;
      } finally {
        request?.signal?.removeEventListener("abort", cancel);
        if (version === generation)
          batch(() => {
            revision.value++;
            pending.value = false;
            pendingRead.value = false;
          });
      }
    }

    /** `expectSession`: this device was signed in last time, so the protection
     * read starts alongside the session read instead of after it. */
    async function refresh(request?: AuthRequestOptions, hint?: { expectSession?: boolean }) {
      const version = generation + 1;
      const ok = await run(() => auth.getSession(request), request, {
        read: true,
        expectSession: hint?.expectSession,
      });
      if (!ok && generation === version && status.peek() === "unknown")
        status.value = "unavailable";
      return ok;
    }

    return {
      user,
      primaryUser,
      protection,
      status,
      pending,
      revision,
      error,
      notice,
      isRefreshing: computed(() => pending.value && pendingRead.value),
      isSignedIn: computed(() => status.value === "signed-in"),
      needsProtection: computed(() =>
        ["setup-required", "challenge-required", "recovery-required"].includes(status.value),
      ),
      suspendProtection() {
        generation++;
        batch(() => {
          revision.value++;
          user.value = null;
          protection.value = null;
          pending.value = false;
          pendingRead.value = false;
          status.value = "unknown";
        });
      },
      /** Adopt only a server ceremony response from this exact live identity. */
      acceptProtection(security: AccountSecurityStatus, account: string, expectedRevision: number) {
        if (
          primaryUser.peek()?.id !== account ||
          revision.peek() !== expectedRevision ||
          pending.peek()
        )
          return false;
        batch(() => {
          revision.value++;
          settle(primaryUser.peek(), security);
        });
        return true;
      },
      refresh,
      /**
       * Picks up an email confirmed elsewhere without closing private authority.
       * Only the verified flag of the same signed-in identity changes; any other
       * session change goes through the full gated refresh.
       */
      async refreshVerification(request?: AuthRequestOptions) {
        const current = user.peek();
        if (!current || current.emailVerified || pending.peek()) return false;
        const version = generation,
          expected = revision.peek();
        let next: SessionUser | null;
        try {
          next = await auth.getSession({ ...request, fresh: true });
        } catch {
          return false;
        }
        if (
          version !== generation ||
          revision.peek() !== expected ||
          pending.peek() ||
          request?.signal?.aborted
        )
          return false;
        const live = user.peek();
        if (!live || live.id !== current.id) return false;
        if (!next || next.id !== live.id || next.email !== live.email) return refresh(request);
        if (!next.emailVerified) return false;
        // Same identity and protection: keep `revision` so private views stay mounted.
        batch(() => {
          user.value = { ...live, emailVerified: true };
          if (primaryUser.peek()?.id === live.id)
            primaryUser.value = { ...primaryUser.peek()!, emailVerified: true };
        });
        return true;
      },
      /** A saved name change for the same signed-in identity; nothing else moves. */
      renamed(id: string, name: string) {
        batch(() => {
          const live = user.peek();
          if (live?.id === id) user.value = { ...live, name };
          const primary = primaryUser.peek();
          if (primary?.id === id) primaryUser.value = { ...primary, name };
        });
      },
      /** The server ended the session: drop it without a network call. A
       * revoked own session or deleted account also clears device recovery. */
      expire(cause: SessionEnd = "rejected") {
        if (cause !== "rejected") clearDevice();
        generation++;
        batch(() => {
          revision.value++;
          pending.value = false;
          pendingRead.value = false;
          notice.value = null;
          settle(null);
        });
      },
      signIn: (input: SignInInput, request?: AuthRequestOptions) =>
        run(() => auth.signIn(input, request), request, { credential: true }),
      /** A sign-in ceremony that sets the session cookie itself, such as a passkey
       * (ADR 0234); the session is then read like any other credential result. */
      establish: (
        ceremony: (signal?: AbortSignal) => Promise<void>,
        request?: AuthRequestOptions,
      ) =>
        run(
          async () => {
            await ceremony(request?.signal);
            return auth.getSession({ ...request, fresh: true });
          },
          request,
          { credential: true },
        ),
      signUp: (input: SignUpInput, request?: AuthRequestOptions) =>
        run(() => auth.signUp(input, request), request, {
          credential: true,
          noticeOnEmpty:
            "Check your email for a verification link. If none arrives, resend verification or sign in to your existing account. Private workspaces require an invitation.",
        }),
      /** Every sign-out path (inbox, settings, protection) clears private
       * recovery stores once the server has ended the session. */
      signOut: (request?: AuthRequestOptions) =>
        run(async () => {
          await auth.signOut(request);
          clearDevice();
          return null;
        }, request),
      clearError() {
        error.value = null;
        notice.value = null;
      },
      async sendVerification(callbackURL: string, request?: AuthRequestOptions) {
        const account = primaryUser.peek();
        if (!account || account.emailVerified) return false;
        await auth.sendVerificationEmail(account.email, callbackURL, request);
        return !request?.signal?.aborted && primaryUser.peek()?.id === account.id;
      },
    };
  },
);

export type SessionModel = InstanceType<typeof SessionModel>;
