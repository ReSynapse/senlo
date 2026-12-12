import { useEffect, useRef } from "preact/hooks";
import { X } from "lucide-preact";
import { useBackdropDismiss } from "../../components/useBackdropDismiss.ts";

/**
 * A dialog holding a form or a choice of several actions. It shares the confirmation dialog's
 * look (DESIGN.md "Dialogs"): put the actions in `.dialog-actions`, Cancel first and the
 * committing action last. A plain yes/no uses `ConfirmationDialog` instead.
 */
export function Dialog({
  title,
  close,
  children,
  className = "",
}: {
  className?: string;
  title: string;
  close: () => void;
  children: preact.ComponentChildren;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    dismiss = useBackdropDismiss(close);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      class={`mail-dialog ${className}`}
      aria-label={title}
      ref={ref}
      {...dismiss}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div class="dialog-header">
        <h2>{title}</h2>
        <button
          class="icon-button has-tip"
          aria-label="Close dialog"
          data-tip="Close"
          onClick={close}
        >
          <X size={18} />
        </button>
      </div>
      {children}
    </dialog>
  );
}
