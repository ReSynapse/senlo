import { computed, createModel, effect, signal } from "@preact/signals-core";
import { errorMessage } from "../api/client.ts";
import type { AuthPort } from "../auth/port.ts";
import { verificationEmailInput } from "../contracts/session.ts";
import { createForm } from "./form.ts";
import { withHumanCheck, type HumanCheck } from "./human-check.ts";

/** Signed-out email recovery through the existing Better Auth endpoint.
 * A successful request never proves an account exists or mail was delivered. */
export const VerificationResendModel = createModel(
  (auth: AuthPort, callbackURL: string, initialEmail = "", check?: HumanCheck) => {
    const sentTo = signal<string | null>(null),
      error = signal<string | null>(null);
    let version = 0,
      closed = false,
      controller: AbortController | null = null;
    const form = createForm(verificationEmailInput, { email: initialEmail }, async ({ email }) => {
      // Keep the exact old promise single-flight even if a caller resets the
      // generic form or edits the address while its cancellation settles.
      if (closed || controller) return false;
      const admitted = version,
        request = new AbortController();
      controller = request;
      sentTo.value = null;
      error.value = null;
      const current = () => !closed && admitted === version && !request.signal.aborted;
      try {
        let options: { signal: AbortSignal; headers?: Record<string, string> } = {
          signal: request.signal,
        };
        if (check) {
          options = await withHumanCheck(check, options);
          if (!current()) return false;
        }
        await auth.sendVerificationEmail(email, callbackURL, options);
        if (!current()) return false;
        sentTo.value = email;
        return true;
      } catch (caught) {
        if (current()) error.value = errorMessage(caught);
        return false;
      } finally {
        if (controller === request) controller = null;
      }
    });
    const reset = form.reset;
    form.reset = (options) => {
      if (options?.cancelPending) {
        version++;
        controller?.abort();
        sentTo.value = null;
        error.value = null;
      }
      reset(options);
    };
    const stopInput = effect(() => {
      void form.fields.email.value;
      version++;
      controller?.abort();
      sentTo.value = null;
      error.value = null;
    });
    const dispose = effect(() => () => {
      closed = true;
      version++;
      stopInput();
      controller?.abort();
      form.reset({ cancelPending: true });
      sentTo.value = null;
      error.value = null;
    });
    return {
      form,
      sentTo,
      error,
      notice: computed(() =>
        sentTo.value
          ? "If an unverified account matches this address, a verification link has been requested. Check your inbox and spam."
          : null,
      ),
      dispose,
    };
  },
);
export type VerificationResendModel = InstanceType<typeof VerificationResendModel>;
