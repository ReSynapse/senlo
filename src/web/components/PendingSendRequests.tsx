import { useSignal, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import type { MailModel } from "../../core/models/mail.ts";
import type { SendIntentsModel, PendingSendIntent } from "../../core/models/send-intents.ts";
import { usePressed } from "../lib/pressed.ts";
import { Alert } from "./Alert.tsx";
import { ConfirmationDialog } from "./ConfirmationDialog.tsx";

export function PendingSendRequests({ model, mail }: { model: SendIntentsModel; mail: MailModel }) {
  const retry = useSignal<PendingSendIntent | null>(null),
    mode = useSignal<"retry" | "retire">("retry"),
    acknowledged = useSignal(false),
    pressed = usePressed();
  const canRetry = (record: PendingSendIntent) => {
    const selected = mail.selected.value;
    return (
      selected?.id === record.mailId &&
      selected.sendRevision === record.revision &&
      selected.folder === "drafts" &&
      selected.deliveryState === "idle"
    );
  };
  const canRetire = (record: PendingSendIntent) => {
    const selected = mail.selected.value;
    return (
      selected?.id === record.mailId &&
      selected.sendRevision > record.revision &&
      selected.folder === "drafts" &&
      selected.deliveryState === "idle"
    );
  };
  useSignalEffect(() => {
    const records = model.pendingRecords.value;
    void mail.selected.value;
    const record = retry.peek();
    if (
      record &&
      (!records.some((item) => item.intentId === record.intentId) ||
        !(mode.peek() === "retry" ? canRetry(record) : canRetire(record)))
    ) {
      retry.value = null;
      acknowledged.value = false;
    }
  });
  return (
    <Show when={() => model.unconfirmedRecords.value.length > 0 || Boolean(model.error.value)}>
      <section
        aria-label="Unconfirmed send requests"
        class="mail-notice flex min-w-0 flex-col items-start gap-3 [overflow-wrap:anywhere]"
      >
        <strong>Check unconfirmed send requests</strong>
        <p>
          A send may have gone through before we lost the reply. Check it before sending that draft
          again.
        </p>
        <Show when={model.error}>{(error) => <Alert>{error}</Alert>}</Show>
        <Show when={() => !model.ready.value}>
          <button
            class="secondary-button"
            disabled={model.busy.value}
            onClick={() => model.reloadLocal()}
          >
            Reload saved send requests
          </button>
        </Show>
        <For each={model.unconfirmedRecords}>
          {(record) => (
            <div class="flex min-w-0 flex-col gap-2">
              <p>Saved draft revision {record.revision}</p>
              <div class="flex flex-wrap gap-3">
                <button
                  class="secondary-button"
                  disabled={model.busy.value}
                  aria-busy={
                    pressed.busy(`check-${record.intentId}`, model.busy.value) || undefined
                  }
                  onClick={async () => {
                    if (await pressed.press(`check-${record.intentId}`, () => model.check(record)))
                      mail.notice.value = "Send request confirmed: the provider accepted it.";
                  }}
                >
                  Check send request
                </button>
                <button
                  class="quiet-button"
                  disabled={mail.busy.value}
                  aria-busy={pressed.busy(`open-${record.intentId}`, mail.busy.value) || undefined}
                  onClick={() =>
                    void pressed.press(`open-${record.intentId}`, () =>
                      mail.openById(record.mailId),
                    )
                  }
                >
                  Open pending draft
                </button>
                <Show
                  when={() =>
                    model.missingRecords.value.some((item) => item.intentId === record.intentId)
                  }
                >
                  <p role="status">
                    The server has no recorded attempt for this request. Review the draft before
                    retrying it.
                  </p>
                  <button
                    class="secondary-button"
                    disabled={model.busy.value || !canRetry(record)}
                    onClick={() => {
                      retry.value = record;
                      mode.value = "retry";
                      acknowledged.value = false;
                    }}
                  >
                    Retry same send request
                  </button>
                  <Show when={() => canRetire(record)}>
                    <button
                      class="secondary-button"
                      disabled={model.busy.value}
                      onClick={() => {
                        retry.value = record;
                        mode.value = "retire";
                        acknowledged.value = false;
                      }}
                    >
                      Retire superseded request
                    </button>
                  </Show>
                </Show>
              </div>
            </div>
          )}
        </For>
        <Show when={retry}>
          {(record) => (
            <ConfirmationDialog
              title={
                mode.value === "retry" ? "Retry saved send request" : "Retire superseded request"
              }
              confirmLabel={mode.value === "retry" ? "Retry same request" : "Retire old request"}
              tone={mode.value === "retry" ? "primary" : "danger"}
              busy={model.busy.value}
              disabled={
                !acknowledged.value ||
                !(mode.value === "retry" ? canRetry(record) : canRetire(record))
              }
              cancel={() => {
                retry.value = null;
                acknowledged.value = false;
              }}
              confirm={() => {
                if (!acknowledged.peek()) return;
                if (mode.peek() === "retry" && canRetry(record)) void model.retry(record);
                else if (mode.peek() === "retire" && canRetire(record))
                  void model.retireSuperseded(record).then((retired) => {
                    if (retired) mail.notice.value = "Obsolete send request retired.";
                  });
              }}
              error={model.error.value}
            >
              <p>
                {mode.value === "retry"
                  ? "This retries the same request identity and saved draft revision. The server sends it only if that identity has never been claimed and the draft remains unchanged."
                  : "This checks the journal again and removes the old local request only if the saved draft has a newer idle revision. Review and choose Send separately to send the edited draft."}
              </p>
              <p>{mail.selected.value?.subject}</p>
              <p>To: {mail.selected.value?.to || "None"}</p>
              <Show when={() => Boolean(mail.selected.value?.cc)}>
                <p>CC: {mail.selected.value?.cc}</p>
              </Show>
              <Show when={() => Boolean(mail.selected.value?.bcc)}>
                <p>BCC: {mail.selected.value?.bcc}</p>
              </Show>
              <label class="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={acknowledged.value}
                  onChange={(event) => {
                    acknowledged.value = event.currentTarget.checked;
                  }}
                />
                <span>
                  {mode.value === "retry"
                    ? "I reviewed this saved draft and want to retry its original Send request."
                    : "I want to retire the obsolete request. I will review the edited draft before choosing Send again."}
                </span>
              </label>
            </ConfirmationDialog>
          )}
        </Show>
      </section>
    </Show>
  );
}
