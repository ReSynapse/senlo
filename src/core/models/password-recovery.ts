import { createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { errorMessage } from "../api/client.ts";
import type { AuthPort } from "../auth/port.ts";
import { forgotPasswordInput, resetPasswordInput } from "../contracts/session.ts";
import { createForm } from "./form.ts";
import { withHumanCheck, type HumanCheck } from "./human-check.ts";

/**
 * The app screen an emailed reset link may hand its token to: only the exact
 * `<scheme>://reset-password` the Worker emails (src/worker/auth-links.ts), or
 * Expo Go's `exp://host/--/reset-password` in development. Anything else, even
 * a lookalike path or another scheme, gets no hand-off link.
 */
export function resetAppHandoff(
  value: string | null | undefined,
  scheme: string | undefined,
  development: boolean,
): string | null {
  if (!value) return null;
  if (scheme && value === `${scheme}://reset-password`) return value;
  if (!development) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === "exp:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.pathname === "/--/reset-password"
    ? url.href
    : null;
}

export const PasswordRequestModel = createModel(
  (auth: AuthPort, callbackURL: string, check?: HumanCheck) => {
    const sentTo = signal<string | null>(null),
      error = signal<string | null>(null);
    let version = 0,
      controller: AbortController | null = null;
    const form = createForm(forgotPasswordInput, { email: "" }, async ({ email }) => {
      const current = ++version,
        request = new AbortController();
      controller?.abort();
      controller = request;
      error.value = null;
      try {
        let options: { signal: AbortSignal; headers?: Record<string, string> } = {
          signal: request.signal,
        };
        if (check) {
          options = await withHumanCheck(check, options);
          if (current !== version || request.signal.aborted) return false;
        }
        await auth.requestPasswordReset(email, callbackURL, options);
        if (current !== version || request.signal.aborted) return false;
        sentTo.value = email;
        return true;
      } catch (caught) {
        if (current === version && !request.signal.aborted) error.value = errorMessage(caught);
        return false;
      }
    });
    effect(() => () => {
      version++;
      controller?.abort();
      form.reset({ cancelPending: true });
      sentTo.value = null;
      error.value = null;
    });
    return { form, sentTo, error };
  },
);

export interface PasswordResetLink {
  token: string | null;
  invalid: boolean;
}
export const PasswordResetModel = createModel(
  (auth: AuthPort, link: ReadonlySignal<PasswordResetLink>) => {
    const done = signal(false),
      error = signal<string | null>(null);
    let version = 0,
      controller: AbortController | null = null;
    const form = createForm(resetPasswordInput, { password: "" }, async ({ password }) => {
      const target = link.peek();
      if (target.invalid || !target.token || target.token.length > 2048) return false;
      const current = version,
        request = new AbortController();
      controller?.abort();
      controller = request;
      error.value = null;
      try {
        await auth.resetPassword(target.token, password, { signal: request.signal });
        if (current !== version || request.signal.aborted) return false;
        done.value = true;
        // Secrets need not remain in fields after a successful reset.
        form.reset();
        return true;
      } catch (caught) {
        if (current === version && !request.signal.aborted) error.value = errorMessage(caught);
        return false;
      }
    });
    effect(() => {
      const target = link.value;
      version++;
      controller?.abort();
      form.reset({ cancelPending: true });
      done.value = false;
      error.value =
        target.invalid || !target.token || target.token.length > 2048
          ? "This reset link is invalid or has expired."
          : null;
      return () => {
        version++;
        controller?.abort();
        form.reset({ cancelPending: true });
        done.value = false;
      };
    });
    return { form, done, error };
  },
);
