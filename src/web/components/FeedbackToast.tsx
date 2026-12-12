import { useSignal, useSignalEffect } from "@preact/signals";
import type { Signal } from "@preact/signals-core";
import { Show } from "@preact/signals/utils";
import { Check, X } from "lucide-preact";

export function FeedbackToast<T extends string | null>({
  message,
  empty,
  autoDismiss = () => true,
  action,
}: {
  message: Signal<T>;
  empty: NoInfer<T>;
  autoDismiss?: (text: string) => boolean;
  /** A short follow-up such as Undo, offered only for the texts it applies to. */
  action?: { label: string; when: (text: string) => boolean; run: () => void };
}) {
  const hovered = useSignal(false);
  const focused = useSignal(false);
  useSignalEffect(() => {
    const text = message.value,
      pointerInside = hovered.value,
      focusInside = focused.value;
    if (!text) {
      hovered.value = false;
      focused.value = false;
      return;
    }
    if (pointerInside || focusInside || !autoDismiss(text)) return;
    const timer = setTimeout(() => {
      if (message.peek() === text) message.value = empty;
    }, 5000);
    return () => clearTimeout(timer);
  });
  return (
    <Show when={message}>
      {(text) => (
        <div
          class="mail-notice mail-toast"
          onMouseEnter={() => (hovered.value = true)}
          onMouseLeave={() => (hovered.value = false)}
          onFocusIn={() => (focused.value = true)}
          onFocusOut={() => (focused.value = false)}
        >
          <Check size={15} aria-hidden="true" />
          <span role="status">{text}</span>
          {action?.when(text) ? (
            <button
              type="button"
              class="toast-action"
              onClick={() => {
                hovered.value = false;
                focused.value = false;
                message.value = empty;
                action.run();
              }}
            >
              {action.label}
            </button>
          ) : null}
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => {
              hovered.value = false;
              focused.value = false;
              message.value = empty;
            }}
          >
            <X size={15} />
          </button>
        </div>
      )}
    </Show>
  );
}
