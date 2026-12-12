import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import {
  listWorkspaceTasks,
  type TaskActivity,
  type TaskActivityFilter,
} from "../contracts/tasks.ts";
import { getNotionTaskAttempt, reconcileNotionTaskAttempt } from "../contracts/notion.ts";
import type { NotionTaskReceipt } from "../contracts/notion-types.ts";
export interface TaskActivityContext {
  storageKey: string;
  authorityKey: string;
  sourceMailId?: string;
}

export const TASK_ACTIVITY_LABELS = {
  created: "Task created",
  creating: "Creating task",
  needs_review: "Needs review",
  not_created: "Not created",
} as const;
export const TasksModel = createModel(
  (api: ApiClient, context: ReadonlySignal<TaskActivityContext | null>) => {
    const tasks = signal<TaskActivity[]>([]),
      filter = signal<TaskActivityFilter>("all"),
      nextCursor = signal<string | null>(null),
      status = signal<"idle" | "loading" | "ready" | "error">("idle"),
      error = signal<string | null>(null),
      loadingMore = signal(false),
      selected = signal<TaskActivity | null>(null),
      receipt = signal<NotionTaskReceipt | null>(null),
      reviewError = signal<string | null>(null),
      reviewing = signal(false);
    let controller = new AbortController(),
      reviewController = new AbortController();
    function closeReview() {
      reviewController.abort();
      reviewController = new AbortController();
      selected.value = null;
      receipt.value = null;
      reviewError.value = null;
      reviewing.value = false;
    }
    async function load(more = false, requestedFilter = filter.peek()) {
      const scope = context.peek(),
        key = scope?.authorityKey;
      if (!key || (more && (status.peek() !== "ready" || loadingMore.peek() || !nextCursor.peek())))
        return;
      const cursor = more ? nextCursor.peek() : null;
      controller.abort();
      controller = new AbortController();
      const request = controller;
      const current = () => !request.signal.aborted && context.peek()?.authorityKey === key;
      error.value = null;
      if (more) loadingMore.value = true;
      else {
        tasks.value = [];
        nextCursor.value = null;
        status.value = "loading";
        loadingMore.value = false;
      }
      try {
        const result = await api.call(listWorkspaceTasks, {
          query: {
            filter: requestedFilter,
            ...(cursor ? { cursor } : {}),
            ...(scope?.sourceMailId ? { sourceMailId: scope.sourceMailId } : {}),
          },
          signal: request.signal,
        });
        if (!current()) return;
        if (
          scope?.sourceMailId &&
          result.tasks.some((row) => row.source?.id !== scope.sourceMailId)
        )
          throw new Error("Task status did not match this email. Refresh and try again.");
        if (cursor && result.nextCursor === cursor)
          throw new Error("Task list did not advance. Refresh and try again.");
        const previous = more ? tasks.peek() : [];
        tasks.value = [
          ...previous,
          ...result.tasks.filter((row) => !previous.some((item) => item.id === row.id)),
        ];
        nextCursor.value = result.nextCursor;
        status.value = "ready";
      } catch (caught) {
        if (current()) {
          error.value = errorMessage(caught);
          if (!more) status.value = "error";
        }
      } finally {
        if (current()) loadingMore.value = false;
      }
    }
    async function open(task: TaskActivity) {
      const scope = context.peek();
      if (!scope || (scope.sourceMailId && task.source?.id !== scope.sourceMailId)) return;
      closeReview();
      selected.value = task;
      reviewing.value = true;
      const request = reviewController,
        key = context.peek()!.authorityKey;
      try {
        const result = await api.call(getNotionTaskAttempt, {
          params: { id: task.attemptId },
          signal: request.signal,
        });
        if (request.signal.aborted || context.peek()?.authorityKey !== key) return;
        if (
          result.receipt.taskId !== task.id ||
          result.receipt.attempt.id !== task.attemptId ||
          (scope.sourceMailId &&
            result.receipt.attempt.snapshot.sourceMailId !== scope.sourceMailId)
        )
          throw new Error("Task receipt did not match this task.");
        receipt.value = result.receipt;
      } catch (caught) {
        if (!request.signal.aborted && context.peek()?.authorityKey === key)
          reviewError.value = errorMessage(caught);
      } finally {
        if (!request.signal.aborted && context.peek()?.authorityKey === key)
          reviewing.value = false;
      }
    }
    async function reconcile() {
      const before = receipt.peek(),
        task = selected.peek(),
        key = context.peek()?.authorityKey;
      if (!before?.attempt.canReconcile || !task || !key || reviewing.peek()) return;
      const request = reviewController;
      reviewing.value = true;
      reviewError.value = null;
      try {
        const result = await api.call(reconcileNotionTaskAttempt, {
          params: { id: before.attempt.id },
          body: { revision: before.attempt.revision },
          signal: request.signal,
        });
        if (request.signal.aborted || context.peek()?.authorityKey !== key) return;
        if (
          result.receipt.taskId !== task.id ||
          result.receipt.attempt.id !== task.attemptId ||
          (context.peek()?.sourceMailId &&
            result.receipt.attempt.snapshot.sourceMailId !== context.peek()?.sourceMailId)
        )
          throw new Error("Task receipt did not match this task.");
        receipt.value = result.receipt;
        await load();
      } catch (caught) {
        if (!request.signal.aborted && context.peek()?.authorityKey === key)
          reviewError.value = errorMessage(caught);
      } finally {
        if (!request.signal.aborted && context.peek()?.authorityKey === key)
          reviewing.value = false;
      }
    }
    const queryScope = computed(() => {
      const scope = context.value;
      return scope ? JSON.stringify([scope.authorityKey, scope.sourceMailId ?? null]) : null;
    });
    effect(() => {
      const scope = queryScope.value;
      const requestedFilter = filter.value;
      controller.abort();
      closeReview();
      tasks.value = [];
      nextCursor.value = null;
      status.value = "idle";
      error.value = null;
      loadingMore.value = false;
      if (scope) void load(false, requestedFilter);
      return () => {
        controller.abort();
        reviewController.abort();
      };
    });
    return {
      tasks,
      filter,
      nextCursor,
      status,
      error,
      loadingMore,
      selected,
      receipt,
      reviewError,
      reviewing,
      isEmpty: computed(() => status.value === "ready" && tasks.value.length === 0),
      load,
      more: () => load(true),
      open,
      closeReview,
      reconcile,
    };
  },
);
export type TasksModel = InstanceType<typeof TasksModel>;
