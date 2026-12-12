import { Show } from "@preact/signals/utils";
import { X, ArrowUpRight } from "lucide-preact";
import type { TaskActivity } from "../../core/contracts/tasks.ts";
import type { TasksModel } from "../../core/models/tasks.ts";
import { notionTaskLabel } from "../../core/models/notion-task.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { Loading } from "./Loading.tsx";
import { usePressed } from "../lib/pressed.ts";

export function TaskReceipt({
  model,
  id,
  close,
  sourceHref,
}: {
  model: TasksModel;
  id: string;
  close: () => void;
  sourceHref?: (id: string) => string;
}) {
  const pressed = usePressed();
  const busy = (name: string) => pressed.busy(name, model.reviewing.value);
  return (
    <Show when={model.selected}>
      {(task) => (
        <section id={id} class="task-review" aria-label="Task receipt" tabIndex={-1}>
          <div class="task-review-heading">
            <h2>Task receipt</h2>
            <button
              class="icon-button has-tip"
              aria-label="Close task receipt"
              data-tip="Close"
              onClick={close}
            >
              <X size={18} />
            </button>
          </div>
          <Show when={model.reviewError}>{(error) => <Alert>{error}</Alert>}</Show>
          {/* Opening a task loads its receipt; Check and Refresh spin their own button instead. */}
          <Show when={() => model.reviewing.value && !busy("reconcile") && !busy("refresh")}>
            <Loading label="Checking task status…" />
          </Show>
          <Show when={model.receipt}>
            {(receipt) => (
              <>
                <p class="task-receipt-state" role="status">
                  {notionTaskLabel(receipt)}
                </p>
                <h3>{receipt.attempt.snapshot.title}</h3>
                <Show when={() => receipt.attempt.snapshot.notes}>
                  <p class="task-notes">{receipt.attempt.snapshot.notes}</p>
                </Show>
                <Show when={() => receipt.attempt.snapshot.dueDate}>
                  {(due) => <p class="text-sm">Due {due}</p>}
                </Show>
                <Show when={() => receipt.attempt.state === "unknown"}>
                  <p class="text-sm text-muted">
                    We couldn't confirm this task was created. Check Notion before trying again.
                  </p>
                </Show>
                <Show when={() => receipt.attempt.canReconcile}>
                  <Button
                    variant="secondary"
                    disabled={model.reviewing.value}
                    busy={busy("reconcile")}
                    onClick={() => void pressed.press("reconcile", () => model.reconcile())}
                  >
                    Check Notion for task
                  </Button>
                </Show>
                <Show when={() => receipt.attempt.canRetry && task.source}>
                  <p class="text-sm text-muted">
                    Review a fresh attempt from the source email’s task action.
                  </p>
                </Show>
              </>
            )}
          </Show>
          <div class="task-receipt-actions">
            <Button
              variant="secondary"
              disabled={model.reviewing.value}
              busy={busy("refresh")}
              onClick={() => void pressed.press("refresh", () => model.open(task))}
            >
              Refresh receipt
            </Button>
            <Show<TaskActivity["source"]> when={() => (sourceHref ? task.source : null)}>
              {(source) => (
                <a href={sourceHref!(source.id)}>
                  Open source email
                  <ArrowUpRight size={16} aria-hidden="true" />
                </a>
              )}
            </Show>
          </div>
        </section>
      )}
    </Show>
  );
}
