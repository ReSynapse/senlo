import type { ComponentChildren } from "preact";

/**
 * The one error style for a section, form or dialog (DESIGN.md "Controls and states").
 * Field-level messages under a single input use `.form-error` instead.
 */
export function Alert({ children }: { children: ComponentChildren }) {
  return (
    <div role="alert" class="rounded-control bg-danger-soft px-3 py-2 text-sm text-danger">
      {children}
    </div>
  );
}

/**
 * A muted inline status for information that belongs with the surrounding controls.
 * Use FeedbackToast for routine confirmations in workspace settings.
 */
export function Notice({ children }: { children: ComponentChildren }) {
  return (
    <p role="status" class="text-sm text-muted">
      {children}
    </p>
  );
}
