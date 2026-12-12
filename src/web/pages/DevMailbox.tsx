import { useSignal, useSignalEffect } from "@preact/signals";
import type { z } from "zod";
import { For, Show } from "@preact/signals/utils";
import { errorMessage } from "../../core/api/client.ts";
import { listDevMailbox } from "../../core/contracts/dev.ts";
import { Alert } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { useServices } from "../services.ts";

type Message = z.infer<typeof listDevMailbox.response>["messages"][number];

/** Development only: mail captured instead of sent (docs/email.md). */
export function DevMailbox() {
  const { api } = useServices();
  const messages = useSignal<Message[]>([]);
  const error = useSignal<string | null>(null);

  async function load() {
    try {
      messages.value = (await api.call(listDevMailbox, { query: {} })).messages;
      error.value = null;
    } catch (caught) {
      error.value = errorMessage(caught);
    }
  }
  useSignalEffect(() => {
    void load();
  });

  return (
    <div class="flex flex-col gap-6">
      <PageHeader
        title="Dev mailbox"
        description="Emails the app sent in development. Links work like the real thing."
        actions={
          <Button variant="secondary" onClick={() => void load()}>
            Refresh
          </Button>
        }
      />
      <Show when={error}>{(message) => <Alert>{message}</Alert>}</Show>
      <ul class="flex flex-col gap-3">
        <For
          each={messages}
          getKey={(message) => message.id}
          fallback={<p class="text-sm text-muted">No mail yet.</p>}
        >
          {(message) => (
            <li class="rounded-card border border-line bg-surface p-4">
              <p class="font-medium">{message.subject}</p>
              <p class="text-sm text-muted">
                To {message.to} · {message.template} ·{" "}
                {new Date(message.createdAt).toLocaleString()}
              </p>
              <pre class="mt-3 whitespace-pre-wrap break-words font-mono text-xs">
                {message.text}
              </pre>
            </li>
          )}
        </For>
      </ul>
    </div>
  );
}
