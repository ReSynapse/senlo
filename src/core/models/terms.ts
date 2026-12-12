import { computed, createModel, signal } from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import { acceptTerms } from "../contracts/account-security.ts";
import type { SessionModel } from "./session.ts";

/** An existing account accepts the current terms version once (ADR 0153). The
 * server names the version; the client only confirms the one it showed. */
export const TermsAcceptanceModel = createModel((api: ApiClient, session: SessionModel) => {
  const agreed = signal(false),
    busy = signal(false),
    error = signal<string | null>(null);
  const required = computed(() =>
    session.status.value === "signed-in" ? (session.protection.value?.termsRequired ?? null) : null,
  );
  return {
    required,
    agreed,
    busy,
    error,
    async accept() {
      const version = required.peek(),
        account = session.primaryUser.peek()?.id,
        revision = session.revision.peek();
      if (!version || !account || busy.peek()) return false;
      if (!agreed.peek()) {
        error.value = "Accept the terms to continue.";
        return false;
      }
      busy.value = true;
      error.value = null;
      try {
        const status = await api.call(acceptTerms, { body: { version } });
        if (!session.acceptProtection(status, account, revision)) await session.refresh();
        agreed.value = false;
        return true;
      } catch (caught) {
        error.value = errorMessage(caught);
        // A newer version was published: show it rather than accepting it blind.
        if (caught instanceof ApiError && caught.status === 409) {
          agreed.value = false;
          await session.refresh();
        }
        return false;
      } finally {
        busy.value = false;
      }
    },
  };
});
