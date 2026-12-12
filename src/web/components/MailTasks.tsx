import { For, Show } from "@preact/signals/utils";
import { useId } from "preact/hooks";
import { useSignal } from "@preact/signals";
import { ArrowUpRight, ListTodo } from "lucide-preact";
import { TASK_ACTIVITY_LABELS, type TasksModel } from "../../core/models/tasks.ts";
import type { TaskActivity } from "../../core/contracts/tasks.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { TaskReceipt } from "./TaskReceipt.tsx";

export function MailTasks({
  model,
  sourceId,
}: {
  model: TasksModel;
  sourceId: () => string | null;
}) {
  const prefix = useId(),
    reviewId = `${prefix}-receipt`,
    retryId = `${prefix}-retry`,
    checking = useSignal(false),
    rowId = (task: TaskActivity) => `${prefix}-${task.id}`;
  async function refresh(input: HTMLButtonElement) {
    const source = sourceId(),
      article = input.closest("article"),
      restore = document.activeElement === input;
    checking.value = true;
    await model.load();
    checking.value = false;
    if (restore)
      requestAnimationFrame(() => {
        if (
          !article?.isConnected ||
          sourceId() !== source ||
          document.activeElement !== document.body
        )
          return;
        const target =
          document.getElementById(retryId) ??
          article.querySelector<HTMLElement>(
            ".mail-linked-task, .mail-more-actions .action-menu-button",
          );
        target?.focus();
      });
  }
  function open(task: TaskActivity) {
    void model.open(task);
    requestAnimationFrame(() => {
      if (model.selected.peek()?.id === task.id) document.getElementById(reviewId)?.focus();
    });
  }
  function close() {
    const task = model.selected.peek();
    model.closeReview();
    requestAnimationFrame(() => {
      if (task) document.getElementById(rowId(task))?.focus();
    });
  }
  return (
    <Show
      when={() =>
        !!sourceId() &&
        (model.tasks.value.length > 0 ||
          !!model.error.value ||
          !!model.selected.value ||
          checking.value)
      }
    >
      <section class="mail-linked-tasks" aria-label="Linked tasks">
        <h3>Linked tasks</h3>
        <Show when={() => !!model.error.value || checking.value}>
          {() => (
            <>
              <Show when={model.error}>{(error) => <Alert>{error}</Alert>}</Show>
              <Button
                id={retryId}
                variant="secondary"
                disabled={model.status.value === "loading"}
                busy={checking.value}
                onClick={(event) => void refresh(event.currentTarget)}
              >
                Check linked tasks
              </Button>
            </>
          )}
        </Show>
        <For each={model.tasks}>
          {(task) => (
            <button
              id={rowId(task)}
              class="mail-linked-task"
              aria-label={`Review linked task ${task.title || "Untitled task"}`}
              onClick={() => open(task)}
            >
              <ListTodo size={18} aria-hidden="true" />
              <span>
                <strong>{task.title || "Untitled task"}</strong>
                <small>
                  {TASK_ACTIVITY_LABELS[task.state]} · Notion
                  {task.captured ? " · Local captured preview" : ""}
                  {task.dueDate ? ` · Due ${task.dueDate}` : ""}
                </small>
              </span>
              <ArrowUpRight size={16} aria-hidden="true" />
            </button>
          )}
        </For>
        <Show when={model.nextCursor}>
          <Button
            variant="secondary"
            busy={model.loadingMore.value}
            onClick={() => void model.more()}
          >
            Load more linked tasks
          </Button>
        </Show>
        <TaskReceipt model={model} id={reviewId} close={close} />
      </section>
    </Show>
  );
}
