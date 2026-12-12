import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { useLocation } from "preact-iso";
import { ForwardingConfirmationModel } from "../../core/models/mail-forwarding.ts";
import { Alert } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { useServices } from "../services.ts";
import { usePageTitle } from "../lib/head.ts";

export function ConfirmForwarding() {
  usePageTitle("Confirm forwarding");
  const { url } = useLocation();
  return (
    <ConfirmForwardingLink
      key={url}
      tokenValue={new URL(url, window.location.origin).searchParams.get("token") ?? ""}
    />
  );
}
function ConfirmForwardingLink({ tokenValue }: { tokenValue: string }) {
  const { api } = useServices();
  const token = useSignal(tokenValue);
  const model = useModel(() => new ForwardingConfirmationModel(api, token));
  useSignalEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.delete("token");
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
    return () => {
      token.value = "";
    };
  });
  const valid = useComputed(() => /^[a-f0-9]{64}$/.test(token.value));
  return (
    <div class="mx-auto max-w-sm">
      <Card>
        <h1 class="mb-6 text-xl font-semibold">Confirm a forwarding destination</h1>
        <Show
          when={model.confirmed}
          fallback={
            <Show
              when={valid}
              fallback={
                <div class="flex flex-col gap-4">
                  <Alert>
                    This link is missing or has expired. Send a new one from Automations.
                  </Alert>
                  <a href="/app" class="text-sm text-accent underline">
                    Open your mail
                  </a>
                </div>
              }
            >
              <div class="flex flex-col gap-4">
                <p class="text-sm text-muted">
                  Confirm only if you asked ReSynapse Mail to forward mail to this address.
                </p>
                <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
                <Button
                  disabled={!model.canConfirm.value}
                  busy={model.busy.value}
                  onClick={() => void model.confirm()}
                >
                  Confirm forwarding destination
                </Button>
              </div>
            </Show>
          }
        >
          <div class="flex flex-col gap-4">
            <p role="status" class="text-sm">
              Destination confirmed. Choose what to forward in Automations.
            </p>
            <a href="/app/automations/forwarding" class="text-sm text-accent underline">
              Open forwarding settings
            </a>
          </div>
        </Show>
      </Card>
    </div>
  );
}
