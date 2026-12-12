import { batch, computed, createModel, effect, signal } from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import type { AuthRequestOptions } from "../auth/port.ts";
import { continueOAuth } from "../contracts/oauth.ts";
import { signInInput } from "../contracts/session.ts";
import type { SessionModel } from "./session.ts";
import { createForm } from "./form.ts";

export interface SsoPort {
  signIn(email: string, callbackPath: string, request: AuthRequestOptions): Promise<string>;
}
export type LoginDestination = { oauthQuery: string | null; next: string };
export type LoginNavigation = { kind: "internal"; url: string } | { kind: "external"; url: string };
type PendingConnection = {
  query: string;
  step: "selected" | "created";
  userId: string;
  revision: number;
};

/** Authentication and connection continuation are separate operations: retries
 * resume the provider request without repeating account creation or credentials.
 */
export const LoginFlowModel = createModel(
  (api: ApiClient, session: SessionModel, sso?: SsoPort) => {
    const request = signal<LoginDestination | null>(null);
    const connection = signal<PendingConnection | null>(null);
    const error = signal<string | null>(null),
      ssoError = signal<string | null>(null);
    const authenticating = signal(false),
      continuing = signal(false),
      ssoBusy = signal(false);
    const retryable = signal(true);
    const navigation = signal<LoginNavigation | null>(null);
    let requestVersion = 0,
      continuationVersion = 0;
    let authentication: AbortController | null = null,
      continuation: AbortController | null = null,
      federation: AbortController | null = null;

    function clearConnection(resetSso = true) {
      continuationVersion++;
      continuation?.abort();
      federation?.abort();
      if (resetSso) ssoForm.reset({ cancelPending: true });
      batch(() => {
        connection.value = null;
        continuing.value = false;
        ssoBusy.value = false;
        navigation.value = null;
      });
    }
    function prepare(step: PendingConnection["step"]) {
      const current = request.peek(),
        user = session.user.peek();
      if (
        !current?.oauthQuery ||
        !user ||
        session.pending.peek() ||
        session.status.peek() !== "signed-in"
      )
        return false;
      connection.value = {
        query: current.oauthQuery,
        step,
        userId: user.id,
        revision: session.revision.peek(),
      };
      retryable.value = true;
      error.value = null;
      return true;
    }
    async function resume() {
      const current = connection.peek();
      if (!current || continuing.peek() || !retryable.peek()) return false;
      if (
        current.userId !== session.user.peek()?.id ||
        current.revision !== session.revision.peek()
      ) {
        clearConnection();
        return false;
      }
      const version = continuationVersion,
        context = requestVersion,
        controller = new AbortController();
      continuation = controller;
      continuing.value = true;
      error.value = null;
      try {
        const result = await api.call(continueOAuth, {
          body: { [current.step]: true, oauth_query: current.query },
          signal: controller.signal,
        });
        if (
          controller.signal.aborted ||
          version !== continuationVersion ||
          context !== requestVersion ||
          current.revision !== session.revision.peek()
        )
          return false;
        navigation.value = { kind: "external", url: result.url };
        return true;
      } catch (caught) {
        if (
          controller.signal.aborted ||
          version !== continuationVersion ||
          context !== requestVersion
        )
          return false;
        retryable.value = !(
          caught instanceof ApiError && [400, 401, 403, 404].includes(caught.status)
        );
        error.value = retryable.peek()
          ? "You’re signed in. We couldn’t continue the connection. Try again."
          : "This connection request has expired or changed. Restart it from your client.";
        return false;
      } finally {
        if (version === continuationVersion && context === requestVersion) continuing.value = false;
      }
    }
    const ssoForm = createForm(
      signInInput.pick({ email: true }),
      { email: "" },
      async ({ email }) => {
        const current = request.peek();
        if (
          !sso ||
          !current ||
          session.pending.peek() ||
          authenticating.peek() ||
          continuing.peek() ||
          ssoBusy.peek()
        )
          return false;
        const context = requestVersion,
          version = continuationVersion,
          revision = session.revision.peek(),
          controller = new AbortController();
        federation = controller;
        ssoBusy.value = true;
        ssoError.value = null;
        try {
          const callback = current.oauthQuery
            ? "/connect/resume?" + new URLSearchParams({ oauth_query: current.oauthQuery })
            : current.next;
          const url = await sso.signIn(email, callback, { signal: controller.signal });
          if (
            controller.signal.aborted ||
            context !== requestVersion ||
            version !== continuationVersion ||
            revision !== session.revision.peek()
          )
            return false;
          navigation.value = { kind: "external", url };
          return true;
        } catch (caught) {
          if (
            !controller.signal.aborted &&
            context === requestVersion &&
            version === continuationVersion &&
            revision === session.revision.peek()
          )
            ssoError.value = errorMessage(caught);
          return false;
        } finally {
          if (context === requestVersion && version === continuationVersion) ssoBusy.value = false;
        }
      },
    );
    effect(() => {
      const current = request.value;
      requestVersion++;
      authentication?.abort();
      clearConnection();
      batch(() => {
        authenticating.value = false;
        error.value = null;
        ssoError.value = null;
        retryable.value = current !== null;
      });
      return () => {
        requestVersion++;
        authentication?.abort();
        clearConnection();
      };
    });
    let observedUserId = session.user.peek()?.id ?? null;
    effect(() => {
      const previous = connection.peek();
      const revision = session.revision.value,
        userId = session.user.value?.id ?? null,
        identityChanged = userId !== observedUserId;
      observedUserId = userId;
      if (previous?.revision === revision && !identityChanged) return;
      const hadConnection = previous !== null;
      // A session read can settle after typing begins. Its unchanged identity
      // invalidates pending redirects, but does not replace an idle login draft.
      clearConnection(
        identityChanged || hadConnection || ssoBusy.peek() || ssoForm.submitting.peek(),
      );
      if (hadConnection)
        error.value = "Your session changed. Sign in again to continue this connection.";
      if (!hadConnection) error.value = null;
      ssoError.value = null;
    });
    effect(() => {
      if (request.value === null) ssoForm.reset({ cancelPending: true });
      return () => ssoForm.reset({ cancelPending: true });
    });

    return {
      request,
      connection,
      error,
      ssoError,
      retryable,
      authenticating,
      continuing,
      ssoBusy,
      ssoForm,
      hasConnection: computed(() => connection.value !== null),
      busy: computed(() => authenticating.value || continuing.value || ssoBusy.value),
      resume,
      /** Called only after the callback page has loaded its authenticated session. */
      async resumeAfterSso() {
        return prepare("selected") && (await resume());
      },
      async authenticate(
        task: (request: AuthRequestOptions) => Promise<boolean>,
        step: PendingConnection["step"],
      ) {
        const current = request.peek();
        if (!current || authenticating.peek() || continuing.peek() || ssoBusy.peek()) return false;
        const context = requestVersion,
          controller = new AbortController();
        authentication = controller;
        authenticating.value = true;
        error.value = null;
        try {
          const ok = await task({ signal: controller.signal });
          if (!ok || controller.signal.aborted || context !== requestVersion) return false;
          if (session.needsProtection.peek() && session.primaryUser.peek()) {
            const destination = current.oauthQuery
              ? "/connect/resume?" + new URLSearchParams({ oauth_query: current.oauthQuery })
              : current.next;
            navigation.value = {
              kind: "internal",
              url: "/account-security?" + new URLSearchParams({ next: destination }),
            };
            return true;
          }
          if (!session.user.peek() || session.status.peek() !== "signed-in") return false;
          if (!current.oauthQuery) {
            navigation.value = { kind: "internal", url: current.next };
            return true;
          }
          return prepare(step) && (await resume());
        } finally {
          if (context === requestVersion) authenticating.value = false;
        }
      },
      takeNavigation() {
        const result = navigation.peek();
        navigation.value = null;
        return result;
      },
    };
  },
);
export type LoginFlowModel = InstanceType<typeof LoginFlowModel>;
