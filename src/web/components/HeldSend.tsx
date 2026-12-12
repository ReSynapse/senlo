import { signal, useSignal, useSignalEffect } from "@preact/signals";
import { CalendarClock, Check, Send, X } from "lucide-preact";
import type { Mail } from "../../core/contracts/mail.ts";
import { isHeld, laterLabel } from "../../core/mail-later.ts";
import type { MailModel } from "../../core/models/mail.ts";
import { usePressed } from "../lib/pressed.ts";

/** The send the composer just held: for the undo window or until a picked time (ADR 0218). */
export const heldSend = signal<{ id: string; at: number; undo: boolean; key: number } | null>(null);

export function announceHeld(message: Mail, undo: boolean) {
  if (!message.scheduledSendAt) return;
  heldSend.value = { id: message.id, at: message.scheduledSendAt, undo, key: Date.now() };
}

/** "Sending… Undo" during the undo window, then where the message ended up. */
export function HeldSendToast({ model }: { model: MailModel }) {
  const phase = useSignal<"held" | "sent" | "returned" | "late" | null>(null);
  const left = useSignal(0);
  useSignalEffect(() => {
    const held = heldSend.value;
    if (!held) {
      phase.value = null;
      return;
    }
    phase.value = "held";
    const timers: ReturnType<typeof setTimeout>[] = [];
    if (held.undo) {
      const tick = () => {
        left.value = Math.max(0, Math.ceil((held.at - Date.now()) / 1000));
      };
      tick();
      const interval = setInterval(tick, 250);
      timers.push(interval);
      // After the window, check where it went: Sent, back in Drafts, or still on its way.
      const check = async (tries: number) => {
        const latest = await model.refreshMessage(held.id);
        if (heldSend.peek()?.key !== held.key) return;
        if (latest?.folder === "sent") phase.value = "sent";
        else if (latest && latest.deliveryState === "idle") phase.value = "returned";
        else if (tries > 0) {
          timers.push(setTimeout(() => void check(tries - 1), 3000));
          return;
        } else phase.value = "late";
        timers.push(
          setTimeout(() => {
            if (heldSend.peek()?.key === held.key) heldSend.value = null;
          }, 4000),
        );
      };
      timers.push(
        setTimeout(
          () => {
            clearInterval(interval);
            void check(5);
          },
          Math.max(0, held.at - Date.now()) + 1500,
        ),
      );
    } else
      timers.push(
        setTimeout(() => {
          if (heldSend.peek()?.key === held.key) heldSend.value = null;
        }, 8000),
      );
    return () => timers.forEach((timer) => clearTimeout(timer));
  });
  async function undo() {
    const held = heldSend.peek();
    if (!held) return;
    heldSend.value = null;
    const draft = await model.cancelScheduled(held.id);
    if (draft) {
      model.folder.value = "drafts";
      model.open(draft);
    }
  }
  const held = heldSend.value,
    shown = phase.value;
  // The toast closes the moment Undo or Dismiss clears the held send.
  if (!held || !shown) return null;
  return (
    <div class="mail-notice mail-toast held-toast" role="status" aria-live="polite">
      {shown === "held" ? (
        <>
          {held.undo ? <Send size={15} /> : <CalendarClock size={15} />}
          <span>{held.undo ? `Sending in ${left.value}s` : `Sends ${laterLabel(held.at)}`}</span>
          <button type="button" class="held-undo" onClick={() => void undo()}>
            Undo
          </button>
          {held.undo ? (
            // Drains from full to empty over the window; keyed so a new send restarts it.
            <span
              key={held.key}
              class="held-progress"
              aria-hidden="true"
              style={{ "--held-ms": `${Math.max(0, held.at - held.key)}ms` }}
            />
          ) : null}
        </>
      ) : (
        <>
          {shown === "sent" ? <Check size={15} /> : <Send size={15} />}
          <span>
            {shown === "sent"
              ? "Sent"
              : shown === "returned"
                ? "Not sent. It's back in Drafts."
                : "Still sending. Check Sent shortly."}
          </span>
        </>
      )}
      <button type="button" aria-label="Dismiss" onClick={() => (heldSend.value = null)}>
        <X size={15} />
      </button>
    </div>
  );
}

/** Clears the toast once the reader acts on the same held send. */
function settleToast(id: string) {
  if (heldSend.peek()?.id === id) heldSend.value = null;
}

/** In the reader: when a held draft goes out, or why it came back to Drafts. */
export function HeldSendPanel({
  model,
  message,
  edit,
}: {
  model: MailModel;
  message: Mail;
  /** Opens the returned draft in the editor. */
  edit: (draft: Mail) => unknown;
}) {
  const pressed = usePressed();
  if (isHeld(message) && message.scheduledSendAt)
    return (
      <section aria-label="Scheduled send" class="held-panel">
        <CalendarClock size={16} />
        <span>Sends {laterLabel(message.scheduledSendAt)}</span>
        <div>
          <button
            type="button"
            class="secondary-button"
            disabled={model.busy.value}
            aria-busy={pressed.busy("send", model.busy.value) || undefined}
            onClick={() => {
              settleToast(message.id);
              void pressed.press("send", () => model.sendScheduledNow(message.id));
            }}
          >
            Send now
          </button>
          <button
            type="button"
            class="quiet-button"
            disabled={model.busy.value}
            aria-busy={pressed.busy("cancel", model.busy.value) || undefined}
            onClick={async () => {
              settleToast(message.id);
              const draft = await pressed.press("cancel", () => model.cancelScheduled(message.id));
              if (draft) {
                model.folder.value = "drafts";
                model.open(draft);
                edit(draft);
              }
            }}
          >
            Cancel and edit
          </button>
        </div>
      </section>
    );
  if (message.folder === "drafts" && message.deliveryState === "idle" && message.scheduledSendError)
    return (
      <section aria-label="Scheduled send" class="held-panel is-problem" role="status">
        <span>
          Not sent
          {message.scheduledSendAt ? ` at ${laterLabel(message.scheduledSendAt)}` : ""}:{" "}
          {message.scheduledSendError}
        </span>
      </section>
    );
  return null;
}
