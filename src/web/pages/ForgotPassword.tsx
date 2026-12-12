import { computed, useModel } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import type { TargetedSubmitEvent } from "preact";
import { useMemo } from "preact/hooks";
import { PasswordRequestModel } from "../../core/models/password-recovery.ts";
import { createHumanCheck } from "../../core/models/human-check.ts";
import { RegistrationModel } from "../../core/models/onboarding.ts";
import { HumanCheckWidget } from "../components/HumanCheckWidget.tsx";
import { Alert } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { TextField } from "../components/TextField.tsx";
import { useServices } from "../services.ts";
import { usePageTitle } from "../lib/head.ts";

export function ForgotPassword() {
  usePageTitle("Reset your password");
  const { api, auth } = useServices();
  const registration = useModel(() => new RegistrationModel(api));
  const check = useMemo(
    () => createHumanCheck(computed(() => registration.info.value?.turnstileSiteKey)),
    [registration],
  );
  const model = useModel(() => new PasswordRequestModel(auth, "/reset-password", check));
  const { form, sentTo, error } = model;

  function onSubmit(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    void form.submit();
  }

  return (
    <div class="mx-auto max-w-sm">
      <Card>
        <h1 class="mb-6 text-xl font-semibold">Reset your password</h1>
        <Show
          when={sentTo}
          fallback={
            <form class="flex flex-col gap-4" onSubmit={onSubmit} noValidate>
              <p class="text-sm text-muted">We will email you a link to choose a new password.</p>
              <TextField
                label="Email"
                type="email"
                autoComplete="email"
                value={form.fields.email}
                error={form.errors.value.email}
              />
              <HumanCheckWidget check={check} action="password-reset" />
              <Show when={error}>{(message) => <Alert>{message}</Alert>}</Show>
              <Button type="submit" busy={form.submitting.value}>
                Send reset link
              </Button>
            </form>
          }
        >
          {(email) => (
            <p class="text-sm" role="status">
              If an account exists for {email}, a reset link is on its way. It expires in 1 hour.
            </p>
          )}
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
