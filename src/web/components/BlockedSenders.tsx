import { useModel, type ReadonlySignal } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { BlockedSendersModel } from "../../core/models/blocked-senders.ts";
import { useRefreshOnReturn } from "../lib/use-refresh-on-return.ts";
import { useServices } from "../services.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { FeedbackToast } from "./FeedbackToast.tsx";
import { Loading } from "./Loading.tsx";

/** Senders whose later mail goes to Spam, each with Unblock (Mail settings). */
export function BlockedSenders({ context }: { context: ReadonlySignal<string | null> }) {
  const { api } = useServices();
  const model = useModel(() => new BlockedSendersModel(api, context));
  useRefreshOnReturn(
    () => model.load({ quiet: true }),
    () => model.status.peek() === "ready" && !model.busy.peek(),
  );
  return (
    <section
      aria-labelledby="blocked-senders"
      class="flex flex-col gap-3 border-t border-line pt-5"
    >
      <FeedbackToast message={model.notice} empty="" />
      <div class="flex flex-col gap-1">
        <h2 id="blocked-senders" class="text-base font-semibold">
          Blocked senders
        </h2>
        <p class="text-sm text-muted">Their later mail goes straight to Spam.</p>
      </div>
      <Show when={() => model.status.value === "loading" || model.status.value === "idle"}>
        <Loading label="Loading blocked senders" />
      </Show>
      <Show when={() => model.status.value === "error"}>
        <div class="flex flex-col items-start gap-3">
          <Alert>{model.error.value || "Blocked senders could not be loaded."}</Alert>
          <Button variant="secondary" onClick={() => void model.load()}>
            Try again
          </Button>
        </div>
      </Show>
      <Show when={() => model.status.value === "ready"}>
        <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
        <Show
          when={() => model.senders.value.length > 0}
          fallback={
            <p class="text-sm text-muted">
              No one is blocked. Use Block sender in a message's More actions.
            </p>
          }
        >
          <ul class="divide-y divide-line rounded-card border border-line bg-surface">
            <For each={model.senders} getKey={(entry) => entry.id}>
              {(entry) => (
                <li class="flex flex-wrap items-center justify-between gap-3 px-4 py-2">
                  <span class="min-w-0 break-words text-sm">{entry.sender}</span>
                  <Button
                    variant="ghost"
                    aria-label={`Unblock ${entry.sender}`}
                    busy={model.busy.value === entry.id}
                    disabled={Boolean(model.busy.value)}
                    onClick={() => void model.unblock(entry.id)}
                  >
                    Unblock
                  </Button>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Show>
    </section>
  );
}
