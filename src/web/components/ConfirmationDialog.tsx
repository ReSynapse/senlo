import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef } from "preact/hooks";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { useBackdropDismiss } from "./useBackdropDismiss.ts";

/**
 * The one confirmation dialog (DESIGN.md "Dialogs"): title, a short body, then Cancel and the
 * confirming action at the foot, right-aligned. Work in progress shows as a spinner on the
 * confirming button; only real progress (`progress`) gets a status line. Escape and the
 * backdrop cancel unless the action is running.
 */
export function ConfirmationDialog({
  title,
  children,
  confirmLabel,
  busyLabel,
  cancelLabel = "Cancel",
  tone = "danger",
  confirm,
  cancel,
  busy,
  disabled,
  error,
  progress,
}: {
  title: string;
  children: ComponentChildren;
  confirmLabel: string;
  /** Replaces the confirming label while busy, e.g. "Deleting…". */
  busyLabel?: string;
  cancelLabel?: string;
  /** `danger` for actions that remove or cannot be undone. */
  tone?: "danger" | "primary";
  confirm: () => void;
  cancel: () => void;
  busy?: boolean;
  disabled?: boolean;
  error?: string | null;
  /** Progress of a long, bounded action ("Removing draft history…"). */
  progress?: string | null;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    id = useId(),
    dismiss = useBackdropDismiss(() => {
      if (!busy) cancel();
    });
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      {...dismiss}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) cancel();
      }}
      class="confirm-dialog"
    >
      <h2 id={id}>{title}</h2>
      <div class="confirm-dialog-body">{children}</div>
      {error ? <Alert>{error}</Alert> : null}
      {busy && progress ? (
        <p role="status" class="confirm-dialog-progress">
          {progress}
        </p>
      ) : null}
      <div class="confirm-dialog-actions">
        <Button variant="secondary" autoFocus disabled={busy} onClick={cancel}>
          {cancelLabel}
        </Button>
        <Button
          variant={tone === "danger" ? "destructive" : "primary"}
          disabled={disabled}
          busy={busy}
          onClick={confirm}
        >
          {busy && busyLabel ? busyLabel : confirmLabel}
        </Button>
      </div>
    </dialog>
  );
}
