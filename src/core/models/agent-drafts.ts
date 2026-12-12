import { createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import { listAgentDrafts, type AgentDraftReview } from "../contracts/agents.ts";

/** A read-only personal queue. Review still opens the owned canonical message. */
export const AgentDraftsModel = createModel(
  (api: ApiClient, authority: ReadonlySignal<string | null>) => {
    const drafts = signal<AgentDraftReview[]>([]),
      status = signal<"idle" | "loading" | "ready" | "error">("idle"),
      error = signal<string | null>(null),
      nextCursor = signal<string | null>(null),
      loadingMore = signal(false);
    let controller: AbortController | null = null;
    async function load(more = false) {
      const key = authority.peek();
      if (!key || (more && (status.peek() !== "ready" || loadingMore.peek() || !nextCursor.peek())))
        return;
      const cursor = more ? nextCursor.peek() : null;
      controller?.abort();
      const request = new AbortController();
      controller = request;
      const current = () => !request.signal.aborted && authority.peek() === key;
      error.value = null;
      loadingMore.value = more;
      if (!more) {
        drafts.value = [];
        nextCursor.value = null;
        status.value = "loading";
      }
      try {
        const result = await api.call(listAgentDrafts, {
          query: cursor ? { cursor } : {},
          signal: request.signal,
        });
        if (!current()) return;
        if (cursor && result.nextCursor === cursor)
          throw new ApiError(0, "stalled_page", "Draft list did not advance. Try again.");
        const previous = more ? drafts.peek() : [];
        // A draft can move between pages when an agent edits it. Keep its
        // latest received state without duplicating the review link.
        const incoming = new Map(result.drafts.map((row) => [row.id, row]));
        drafts.value = [
          ...previous.map((row) => incoming.get(row.id) ?? row),
          ...result.drafts.filter((row) => !previous.some((before) => before.id === row.id)),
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
    effect(() => {
      const key = authority.value;
      controller?.abort();
      drafts.value = [];
      nextCursor.value = null;
      status.value = "idle";
      error.value = null;
      loadingMore.value = false;
      if (key) void load();
      return () => controller?.abort();
    });
    return { drafts, status, error, nextCursor, loadingMore, load, more: () => load(true) };
  },
);
