import { useSignal } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import type { Mail } from "../../core/contracts/mail.ts";
import { unsubscribeMethod } from "../../core/mail-unsubscribe.ts";
import type { MailModel } from "../../core/models/mail.ts";
import { ConfirmationDialog } from "./ConfirmationDialog.tsx";

/**
 * A quiet "Unsubscribe" beside the sender of mail whose List-Unsubscribe
 * offers a way out. One confirmation, then: the server's one-click request
 * (RFC 8058), the sender's page in a new tab, or a new message to the list.
 */
export function MailUnsubscribe({
  model,
  message,
  writeMessage,
}: {
  model: MailModel;
  message: Mail;
  writeMessage: () => unknown;
}) {
  const open = useSignal(false);
  const done = useSignal(false);
  const method = unsubscribeMethod(message.unsubscribe);
  if (!method) return null;
  const name = message.senderName || message.from;
  const offer = message.unsubscribe!;
  function close() {
    if (model.busy.peek()) return;
    model.error.value = null;
    open.value = false;
  }
  async function confirm() {
    if (method === "one-click") {
      if (await model.unsubscribe(message.id)) {
        done.value = true;
        open.value = false;
      }
      return;
    }
    open.value = false;
    if (method === "link") window.open(offer.url!, "_blank", "noopener,noreferrer");
    else void writeMessage();
  }
  return (
    <>
      <Show
        when={done}
        fallback={
          <button
            type="button"
            class="unsubscribe-button"
            disabled={model.busy.value}
            onClick={() => {
              model.error.value = null;
              open.value = true;
            }}
          >
            Unsubscribe
          </button>
        }
      >
        <span class="unsubscribe-button is-done">Unsubscribed</span>
      </Show>
      <Show when={open}>
        <ConfirmationDialog
          title={`Unsubscribe from ${name}?`}
          tone="primary"
          confirmLabel={
            method === "one-click"
              ? "Unsubscribe"
              : method === "link"
                ? "Open page"
                : "Write message"
          }
          busyLabel="Unsubscribing…"
          confirm={() => void confirm()}
          cancel={close}
          busy={model.busy.value}
          error={open.value ? model.error.value : null}
        >
          <p>
            {method === "one-click"
              ? `${name} will be asked to stop sending mail here. Mail you already have stays.`
              : method === "link"
                ? `${name}’s unsubscribe page opens in a new tab.`
                : `A message to ${offer.mailto!.address} opens for you to send.`}
          </p>
        </ConfirmationDialog>
      </Show>
    </>
  );
}
