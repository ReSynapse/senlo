import { useModel, useSignal, useSignalEffect } from "@preact/signals";
import type { ReadonlySignal } from "@preact/signals-core";
import { Show } from "@preact/signals/utils";
import type { Domain } from "../../core/contracts/domains.ts";
import { MailRoutingModel } from "../../core/models/mail-routing.ts";
import { useServices } from "../services.ts";
import { Alert, Notice } from "./Alert.tsx";
import { Loading } from "./Loading.tsx";

export function MailRouting({
  domain,
  context,
  revision,
  disabled,
}: {
  domain: Domain;
  context: ReadonlySignal<string | null>;
  // Domain and mailbox writes change which inboxes can receive catch-all mail.
  revision: ReadonlySignal<number>;
  disabled: boolean;
}) {
  const { api } = useServices();
  const model = useModel(() => new MailRoutingModel(api, context, domain.id));
  const seen = useSignal(revision.peek()),
    refreshing = useSignal(false);
  useSignalEffect(() => {
    const next = revision.value;
    if (next === seen.peek()) return;
    seen.value = next;
    void model.load();
  });
  async function refresh() {
    refreshing.value = true;
    try {
      await model.load();
    } finally {
      refreshing.value = false;
    }
  }
  return (
    <section
      class="mt-5 grid gap-3 border-t border-line pt-4"
      aria-label={`Mail routing for ${domain.name}`}
    >
      <h4 class="font-medium">Catch-all delivery</h4>
      <p class="text-sm text-muted">
        Choose an inbox for addresses you have not created on this domain. Existing mailboxes keep
        their own mail.
      </p>
      <Show when={model.error}>{(error) => <Alert>{error}</Alert>}</Show>
      <Show when={model.notice}>{(notice) => <Notice>{notice}</Notice>}</Show>
      <Show when={() => model.status.value === "loading" && !refreshing.value}>
        <Loading label="Loading routing…" />
      </Show>
      <Show when={() => model.settings.value && !model.settings.value.canRoute}>
        <p class="text-sm text-muted">
          Verify domain ownership and finish mail setup before enabling catch-all.
        </p>
      </Show>
      <div class="grid gap-1.5 text-sm font-medium">
        <label for={`catch-all-${domain.id}`}>Catch-all inbox for {domain.name}</label>
        <select
          id={`catch-all-${domain.id}`}
          value={model.selectedMailboxId.value}
          disabled={disabled || model.busy.value || model.status.value !== "ready"}
          onChange={(event) => {
            model.selectedMailboxId.value = event.currentTarget.value;
          }}
          class="field-select w-full font-normal"
        >
          <option value="">Off — reject unknown addresses</option>
          {model.settings.value?.mailboxes.map((box) => (
            <option key={box.id} value={box.id} disabled={!model.settings.value?.canRoute}>
              {box.name} · {box.address}
            </option>
          ))}
        </select>
      </div>
      <div class="flex flex-wrap gap-2">
        <button
          class="secondary-button"
          aria-label={`Save catch-all for ${domain.name}`}
          aria-busy={model.busy.value || undefined}
          disabled={disabled || !model.canSave.value}
          onClick={() => void model.save()}
        >
          Save catch-all
        </button>
        <button
          class="quiet-button"
          aria-label={`Refresh routing for ${domain.name}`}
          aria-busy={refreshing.value || undefined}
          disabled={model.busy.value || model.status.value === "loading"}
          onClick={() => void refresh()}
        >
          Refresh routing
        </button>
      </div>
    </section>
  );
}
