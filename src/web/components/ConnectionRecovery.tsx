import { Show } from "@preact/signals/utils";
import type { LoginFlowModel } from "../../core/models/login-flow.ts";
import { useServices } from "../services.ts";
import { Button } from "./Button.tsx";
import { Card } from "./Card.tsx";
import { Alert } from "./Alert.tsx";
import { Loading } from "./Loading.tsx";
import { usePressed } from "../lib/pressed.ts";

export function ConnectionRecovery({
  model,
  onNavigate,
}: {
  model: LoginFlowModel;
  onNavigate: () => void;
}) {
  const { session } = useServices();
  const pressed = usePressed();
  // A retry shows on its button; continuing straight after sign-in has no button to show it on.
  const retrying = pressed.busy("retry", model.continuing.value);
  return (
    <div class="mx-auto w-full max-w-sm">
      <Card>
        <h1 class="text-xl font-semibold">Continue your connection</h1>
        <p class="mt-4">Signed in as {session.user.value?.name}.</p>
        {model.continuing.value && !retrying ? (
          <Loading label="Continuing to permissions…" class="mt-4" />
        ) : null}
        <Show when={model.error}>
          {(message) => (
            <div class="mt-4">
              <Alert>{message}</Alert>
            </div>
          )}
        </Show>
        {model.retryable.value && (!model.continuing.value || retrying) ? (
          <div class="mt-5">
            <Button
              busy={retrying}
              onClick={() => void pressed.press("retry", () => model.resume()).then(onNavigate)}
            >
              Retry connection
            </Button>
          </div>
        ) : null}
        <a href="/app" class="mt-5 block text-sm text-muted underline">
          Open your inbox
        </a>
      </Card>
    </div>
  );
}
