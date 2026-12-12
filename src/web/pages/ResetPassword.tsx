import { useModel, useSignal } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import type { TargetedSubmitEvent } from "preact";
import { useLocation } from "preact-iso";
import { useEffect, useMemo } from "preact/hooks";
import {
  PasswordResetModel,
  resetAppHandoff,
  type PasswordResetLink,
} from "../../core/models/password-recovery.ts";
import { Alert } from "../components/Alert.tsx";
import { BUTTON_CLASSES, Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { TextField } from "../components/TextField.tsx";
import { useServices } from "../services.ts";
import { usePageTitle } from "../lib/head.ts";

/** Emailed links carry the token in the fragment, so it never reaches the server
 * or its logs. A native request adds its exact app screen (`app`) for a hand-off. */
function emailedLink() {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  // Anything but the app's own reset screen gets no hand-off; the reset still works here.
  const app = resetAppHandoff(
    fragment.get("app"),
    import.meta.env.VITE_MOBILE_APP_SCHEME,
    import.meta.env.DEV,
  );
  return { token: fragment.get("token") ?? "", app };
}

export function ResetPassword() {
  usePageTitle("Choose a new password");
  const { auth } = useServices();
  const { query } = useLocation();
  const emailed = useSignal(useMemo(emailedLink, []));
  // Older links went through the Worker, which redirects with ?token=… or ?error=….
  const token = emailed.value.token || query.token || "";
  useEffect(() => {
    // Keep the token out of the address bar, history and later copied links.
    const clear = () => {
      const url = new URL(window.location.href);
      if (!url.hash && !url.searchParams.has("token")) return;
      url.searchParams.delete("token");
      history.replaceState(history.state, "", url.pathname + url.search);
    };
    // Opening another emailed link in this tab only changes the fragment.
    const opened = () => {
      const next = emailedLink();
      if (next.token) emailed.value = next;
      clear();
    };
    clear();
    window.addEventListener("hashchange", opened);
    return () => window.removeEventListener("hashchange", opened);
  }, [emailed]);
  const link = useSignal<PasswordResetLink>({
    token: token || null,
    invalid: Boolean(query.error),
  });
  const model = useModel(() => new PasswordResetModel(auth, link));
  const { form, done, error } = model;
  useEffect(() => {
    link.value = { token: token || null, invalid: Boolean(query.error) };
  }, [token, query.error, link]);

  function onSubmit(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    void form.submit();
  }

  // A missing or refused link has nothing to save; it offers a fresh one instead.
  const linkInvalid = !token || token.length > 2048 || Boolean(query.error);
  return (
    <div class="mx-auto max-w-sm">
      <Card>
        <h1 class="mb-6 text-xl font-semibold">Choose a new password</h1>
        {emailed.value.app && token && (
          <p class="mb-4 text-sm">
            Requested in the app?{" "}
            <a
              href={`${emailed.value.app}?token=${encodeURIComponent(token)}`}
              class="text-accent underline"
            >
              Open the app
            </a>{" "}
            or choose it here.
          </p>
        )}
        <Show
          when={done}
          fallback={
            linkInvalid ? (
              <div class="flex flex-col gap-4">
                <Show when={error}>{(message) => <Alert>{message}</Alert>}</Show>
                <a href="/forgot-password" class={BUTTON_CLASSES.primary}>
                  Request another link
                </a>
              </div>
            ) : (
              <form class="flex flex-col gap-4" onSubmit={onSubmit} noValidate>
                <TextField
                  label="New password"
                  type="password"
                  autoComplete="new-password"
                  value={form.fields.password}
                  error={form.errors.value.password}
                />
                <Show when={error}>{(message) => <Alert>{message}</Alert>}</Show>
                <Button type="submit" busy={form.submitting.value}>
                  Save password
                </Button>
                {error.value ? (
                  <a href="/forgot-password" class="self-start text-sm text-accent underline">
                    Request another link
                  </a>
                ) : null}
              </form>
            )
          }
        >
          <p class="text-sm" role="status">
            Password changed. Other sessions were signed out.{" "}
            <a href="/sign-in" class="text-accent underline">
              Sign in
            </a>
          </p>
        </Show>
      </Card>
      <p class="mt-4 text-center text-sm text-muted">
        <a href="/sign-in" class="inline-flex min-h-11 items-center text-accent underline">
          Back to sign in
        </a>
      </p>
    </div>
  );
}
