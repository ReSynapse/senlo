import { computed, useModel } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import type { TargetedSubmitEvent } from "preact";
import { useMemo } from "preact/hooks";
import { useLocation } from "preact-iso";
import { VerificationResendModel } from "../../core/models/verification-resend.ts";
import { createHumanCheck } from "../../core/models/human-check.ts";
import { RegistrationModel } from "../../core/models/onboarding.ts";
import { HumanCheckWidget } from "../components/HumanCheckWidget.tsx";
import { Alert } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { TextField } from "../components/TextField.tsx";
import { authFlowLink } from "../lib/oauth.ts";
import { safeNext } from "../lib/navigation.ts";
import { useServices } from "../services.ts";
import { usePageTitle } from "../lib/head.ts";

export function VerifyEmail() {
  usePageTitle("Resend verification email");
  const { api, auth } = useServices(),
    { query } = useLocation();
  const registration = useModel(() => new RegistrationModel(api));
  const check = useMemo(
    () => createHumanCheck(computed(() => registration.info.value?.turnstileSiteKey)),
    [registration],
  );
  const model = useModel(() => new VerificationResendModel(auth, "/app?verified=1", "", check));
  const { form, notice, error } = model;

  function onSubmit(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    void form.submit();
  }

  return (
    <div class="mx-auto max-w-sm">
      <Card>
        <h1 class="mb-6 text-xl font-semibold">Resend verification email</h1>
        <form class="flex flex-col gap-4" onSubmit={onSubmit} noValidate>
          <p class="text-sm text-muted">Request a fresh link to confirm your email address.</p>
          <TextField
            label="Email"
            type="email"
            autoComplete="email"
            value={form.fields.email}
            error={form.errors.value.email}
          />
          <HumanCheckWidget check={check} action="verify-email" />
          <Show when={error}>{(message) => <Alert>{message}</Alert>}</Show>
          <Show when={form.error}>{(message) => <Alert>{message}</Alert>}</Show>
          <Show when={notice}>
            {(message) => (
              <p class="text-sm" role="status">
                {message}
              </p>
            )}
          </Show>
          <Button type="submit" busy={form.submitting.value}>
            Send verification link
          </Button>
        </form>
      </Card>
      <p class="mt-4 text-center text-sm text-muted">
        <a
          href={authFlowLink("/sign-in", safeNext(query.next))}
          class="inline-flex min-h-11 items-center text-accent underline"
        >
          Back to sign in
        </a>
      </p>
    </div>
  );
}
