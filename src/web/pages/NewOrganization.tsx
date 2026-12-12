import { useSignal } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import type { TargetedSubmitEvent } from "preact";
import { useLocation } from "preact-iso";
import { Alert, Notice } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { TextField } from "../components/TextField.tsx";
import { useServices } from "../services.ts";

export function NewOrganization() {
  const { organizations } = useServices();
  const { route } = useLocation();
  const form = organizations.createOrganization;
  const refreshing = useSignal(false);

  async function refresh() {
    refreshing.value = true;
    try {
      await organizations.load();
    } finally {
      refreshing.value = false;
    }
  }

  async function onSubmit(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (await form.submit()) route("/app");
  }

  return (
    <div class="mx-auto max-w-md">
      <Card>
        <h1 class="mb-4 text-xl font-semibold">New organization</h1>
        <form class="flex flex-col gap-4" onSubmit={onSubmit} noValidate>
          <TextField
            label="Organization name"
            value={form.fields.name}
            error={form.errors.value.name}
            disabled={organizations.busy.value}
          />
          <Show when={organizations.error}>{(message) => <Alert>{message}</Alert>}</Show>
          <Show when={organizations.notice}>{(message) => <Notice>{message}</Notice>}</Show>
          <Show when={() => organizations.status.value === "error" || refreshing.value}>
            <Button
              variant="secondary"
              busy={refreshing.value}
              disabled={organizations.busy.value}
              onClick={() => void refresh()}
            >
              Try again
            </Button>
          </Show>
          <Button type="submit" busy={form.submitting.value}>
            Create organization
          </Button>
        </form>
      </Card>
    </div>
  );
}
