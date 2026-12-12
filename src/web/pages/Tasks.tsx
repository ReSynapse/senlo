import { useComputed, useModel } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { useId } from "preact/hooks";
import { ArrowUpRight, Mail } from "lucide-preact";
import { eventCreationContext } from "../../core/models/event-creation-context.ts";
import { TasksModel, TASK_ACTIVITY_LABELS } from "../../core/models/tasks.ts";
import { TaskReceipt } from "../components/TaskReceipt.tsx";
import type { TaskActivity, TaskActivityFilter } from "../../core/contracts/tasks.ts";
import { useServices } from "../services.ts";
import { PageHeader } from "../components/PageHeader.tsx";
import { Button } from "../components/Button.tsx";
import { Alert } from "../components/Alert.tsx";
import { Loading } from "../components/Loading.tsx";
import { usePressed } from "../lib/pressed.ts";

const date = (value: number) =>
  new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" }).format(
    value,
  );
export function Tasks() {
  const { api, session, organizations, integrations } = useServices();
  const filterId = useId();
  const scope = eventCreationContext(session, organizations);
  const context = useComputed(() => (session.user.value?.emailVerified ? scope.value : null));
  const hasTaskConnection = useComputed(() =>
    integrations.entries.value.some((entry) => entry.workView === "tasks" && entry.connected),
  );
  const hasTaskAction = useComputed(() =>
    integrations.entries.value.some(
      (entry) => entry.workView === "tasks" && entry.available.mailActions && entry.mailActions,
    ),
  );
  const model = useModel(() => new TasksModel(api, context));
  const pressed = usePressed();
  const refreshing = useComputed(() => pressed.busy("refresh", model.status.value === "loading"));
  const sourceLink = (id: string) =>
    `/app?workspace=${encodeURIComponent(organizations.activeId.peek() ?? "")}&mail=${encodeURIComponent(id)}`;
  function open(task: TaskActivity) {
    void model.open(task);
    requestAnimationFrame(() => {
      if (model.selected.peek()?.id === task.id) document.getElementById("task-review")?.focus();
    });
  }
  function close() {
    const id = model.selected.peek()?.id;
    model.closeReview();
    requestAnimationFrame(() => document.getElementById(`task-${id}`)?.focus());
  }
  return (
    <div class="tasks-page">
      <PageHeader
        title="Tasks"
        description="Work prepared from your conversations, with its source and creation status kept together."
        actions={
          <Button
            variant="secondary"
            disabled={!context.value || model.status.value === "loading" || model.loadingMore.value}
            busy={refreshing.value}
            onClick={() => void pressed.press("refresh", () => model.load())}
          >
            Refresh tasks
          </Button>
        }
      />
      <Show when={() => !session.user.value?.emailVerified}>
        <p role="status" class="text-sm text-muted">
          Verify your email to view workspace tasks.
        </p>
      </Show>
      <div class="task-controls">
        <div class="task-filter">
          <label for={filterId}>Task status</label>
          <select
            id={filterId}
            value={model.filter.value}
            disabled={!context.value}
            onChange={(event) =>
              (model.filter.value = event.currentTarget.value as TaskActivityFilter)
            }
          >
            <option value="all">All tasks</option>
            <option value="needs_review">Needs review</option>
            <option value="created">Created tasks</option>
          </select>
        </div>
        <p>Newest requests first. Creation status does not track task completion.</p>
      </div>
      <Show when={model.error}>{(error) => <Alert>{error}</Alert>}</Show>
      <Show when={() => model.status.value === "loading" && !refreshing.value}>
        <Loading label="Loading tasks…" />
      </Show>
      <Show when={model.isEmpty}>
        <div class="tasks-empty">
          <h2>
            {model.filter.value === "all" ? "No tasks from email yet" : "No tasks in this view"}
          </h2>
          <Show
            when={() => model.filter.value === "all"}
            fallback={
              <>
                <p>Choose All tasks to see the rest of your workspace’s requests.</p>
                <Button variant="secondary" onClick={() => (model.filter.value = "all")}>
                  Show all tasks
                </Button>
              </>
            }
          >
            <p>
              {hasTaskAction.value
                ? "Open a conversation and choose its task action from More actions. Review the details before creating the task."
                : hasTaskConnection.value
                  ? "Finish setting up your task app or enable its action in Integrations, then choose it from a conversation."
                  : organizations.canManage.value
                    ? "Connect a task app, then choose its action from a conversation. Review the details before creating a task."
                    : "A workspace admin can connect a task app. You can then prepare and review tasks from conversations."}
            </p>
            <a href={hasTaskAction.value ? "/app" : "/app/integrations"}>
              {hasTaskAction.value
                ? "Choose an email"
                : hasTaskConnection.value
                  ? "Choose task actions"
                  : organizations.canManage.value
                    ? "Connect a task app"
                    : "View integrations"}
              <ArrowUpRight size={16} aria-hidden="true" />
            </a>
          </Show>
        </div>
      </Show>
      <div class={`task-workspace ${model.selected.value ? "has-review" : ""}`}>
        <section aria-label="Tasks from email" class="task-list">
          <For each={model.tasks}>
            {(task) => (
              <article class="task-row">
                <div class="task-row-heading">
                  <h2>{task.title || "Untitled task"}</h2>
                  <span class={`task-state task-${task.state}`}>
                    {TASK_ACTIVITY_LABELS[task.state]}
                  </span>
                </div>
                <p class="task-metadata">
                  Notion{task.captured ? " · Local captured preview" : ""} · {date(task.createdAt)}
                  {task.dueDate ? ` · Due ${task.dueDate}` : ""}
                </p>
                <div class="task-row-footer">
                  <Show<TaskActivity["source"]>
                    when={() => task.source}
                    fallback={<p class="task-source text-muted">Source email removed</p>}
                  >
                    {(source) => (
                      <a class="task-source" href={sourceLink(source.id)}>
                        <Mail size={15} aria-hidden="true" />
                        {source.subject || "(No subject)"}
                      </a>
                    )}
                  </Show>
                  <div class="task-row-actions">
                    <button
                      id={`task-${task.id}`}
                      class="quiet-button"
                      aria-label={`Review task ${task.title || "Untitled task"}`}
                      onClick={() => open(task)}
                    >
                      Review
                    </button>
                    <Show<string | null> when={() => (task.captured ? null : task.pageUrl)}>
                      {(url) => (
                        <a href={url} target="_blank" rel="noopener noreferrer">
                          Open in Notion
                          <ArrowUpRight size={14} aria-hidden="true" />
                        </a>
                      )}
                    </Show>
                  </div>
                </div>
              </article>
            )}
          </For>
          <Show when={model.nextCursor}>
            <Button
              variant="secondary"
              busy={model.loadingMore.value}
              onClick={() => void model.more()}
            >
              Load more tasks
            </Button>
          </Show>
        </section>
        <TaskReceipt model={model} id="task-review" close={close} sourceHref={sourceLink} />
      </div>
    </div>
  );
}
