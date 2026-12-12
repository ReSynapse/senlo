import { useComputed, useModel } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { InvoiceAssistanceModel } from "../../core/models/invoice-assistance.ts";
import { invoiceTaskAmount, invoiceTaskReason } from "../../core/models/notion-task.ts";
import { useServices } from "../services.ts";
import { Button } from "./Button.tsx";
import { Alert } from "./Alert.tsx";
import type { InvoiceEvidence } from "../../core/contracts/mail-extraction.ts";
import { usePressed } from "../lib/pressed.ts";
export function InvoiceAssistance({
  mailId,
  locked,
  applyTitle,
  appendNotes,
  captureEditor,
}: {
  mailId: () => string | null;
  locked: () => boolean;
  applyTitle?: (value: string) => void;
  appendNotes?: (value: string) => void;
  captureEditor: () => () => boolean;
}) {
  const { api, session, organizations } = useServices();
  const context = useComputed(() => {
    const user = session.user.value,
      org = organizations.activeId.value,
      role = organizations.myRole.value,
      source = mailId(),
      status = session.status.value,
      pending = session.pending.value,
      revision = session.revision.value,
      orgReady = organizations.status.value,
      switching = organizations.switching.value,
      disabled = locked();
    return !disabled &&
      user?.emailVerified &&
      org &&
      role &&
      source &&
      status === "signed-in" &&
      !pending &&
      orgReady === "ready" &&
      !switching &&
      role.split(",").some((value) => ["owner", "admin"].includes(value.trim()))
      ? { key: `${user.id}:${org}:${role}:${revision}:${source}`, mailId: source }
      : null;
  });
  const model = useModel(() => new InvoiceAssistanceModel(api, context));
  const pressed = usePressed();
  return (
    <Show when={context}>
      <details class="my-4 border-y border-line py-3" aria-label="Invoice assistance">
        <summary class="cursor-pointer font-semibold">Invoice facts</summary>
        <p class="my-2 text-sm text-muted">
          Uses the same verified source facts as forwarding and tasks. Review before applying.
        </p>
        <div class="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            disabled={!model.canLoad.value}
            busy={pressed.busy("load", model.busy.value)}
            onClick={() => void pressed.press("load", () => model.load())}
          >
            Load invoice facts
          </Button>
          <Show when={() => !!model.receipt.value || model.unconfirmed.value}>
            <Button
              variant="secondary"
              disabled={model.busy.value}
              busy={pressed.busy("check", model.busy.value)}
              onClick={() => void pressed.press("check", () => model.check())}
            >
              Check invoice facts
            </Button>
          </Show>
        </div>
        <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
        <Show when={() => model.unconfirmed.value && !model.busy.value}>
          <p role="status" class="text-sm">
            We couldn't confirm the analysis. Check it before trying again.
          </p>
        </Show>
        <Show when={model.receipt}>
          {(receipt) => (
            <div class="mt-3 space-y-2">
              <p role="status" class="text-sm">
                {receipt.state === "ready"
                  ? "Invoice facts ready"
                  : invoiceTaskReason(receipt.reason)}
              </p>
              <Show<InvoiceEvidence | null> when={() => receipt.evidence}>
                {(evidence) => (
                  <>
                    <p>
                      {evidence.facts.currency} {invoiceTaskAmount(evidence.facts.amountMinor)}
                    </p>
                    <blockquote class="break-words text-sm text-muted">
                      “{evidence.facts.context.text}”
                    </blockquote>
                    <div class="flex flex-wrap gap-2">
                      {applyTitle && (
                        <Button
                          variant="secondary"
                          disabled={model.busy.value}
                          busy={pressed.busy("title", model.busy.value)}
                          onClick={() =>
                            void pressed.press("title", () =>
                              model.apply("title", applyTitle, captureEditor()),
                            )
                          }
                        >
                          Use invoice title
                        </Button>
                      )}
                      {appendNotes && (
                        <Button
                          variant="secondary"
                          disabled={model.busy.value}
                          busy={pressed.busy("notes", model.busy.value)}
                          onClick={() =>
                            void pressed.press("notes", () =>
                              model.apply("notes", appendNotes, captureEditor()),
                            )
                          }
                        >
                          Append invoice notes
                        </Button>
                      )}
                    </div>
                  </>
                )}
              </Show>
            </div>
          )}
        </Show>
      </details>
    </Show>
  );
}
