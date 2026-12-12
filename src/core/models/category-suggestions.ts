import { createModel, effect, signal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import {
  acceptCategorySuggestion,
  dismissCategorySuggestion,
  listCategorySuggestions,
  type CategorySuggestion,
} from "../contracts/mail.ts";
import type { MailModel } from "./mail.ts";

/**
 * Catalog categories worth adding, from uncategorised mail (ADR 0219). Loads
 * for the workspace the mail model is showing; a reply for an earlier
 * workspace is discarded. Adding one also refreshes categories and mail.
 */
export const CategorySuggestionsModel = createModel((api: ApiClient, mail: MailModel) => {
  const suggestions = signal<CategorySuggestion[]>([]),
    busy = signal(false),
    error = signal<string | null>(null),
    notice = signal("");
  let workspace: string | null = null,
    inflight: AbortController | null = null;

  async function load() {
    inflight?.abort();
    const current = workspace;
    if (!current) return;
    const controller = new AbortController();
    inflight = controller;
    try {
      const result = await api.call(listCategorySuggestions, { signal: controller.signal });
      if (!controller.signal.aborted && workspace === current)
        suggestions.value = result.suggestions;
    } catch {
      // Suggestions are optional; a failed read never blocks mail.
      if (!controller.signal.aborted && workspace === current) suggestions.value = [];
    }
  }

  effect(() => {
    const ready = mail.readyContext.value;
    if (ready === workspace) return;
    workspace = ready;
    suggestions.value = [];
    error.value = null;
    notice.value = "";
    if (ready) void load();
  });
  effect(() => () => inflight?.abort());

  async function act(key: CategorySuggestion["key"], accept: boolean) {
    const current = workspace;
    if (!current || busy.peek()) return false;
    busy.value = true;
    error.value = null;
    try {
      if (accept) {
        const result = await api.call(acceptCategorySuggestion, {
          params: { key },
          body: undefined,
        });
        if (workspace !== current) return false;
        await mail.reloadCategories();
        await mail.load({ fresh: true });
        // After the refresh: a fresh load briefly leaves the ready context, which clears the notice.
        if (workspace !== current) return false;
        notice.value =
          result.assigned === 1
            ? `Added ${result.category.name} and filed 1 message there.`
            : `Added ${result.category.name} and filed ${result.assigned} messages there.`;
      } else {
        await api.call(dismissCategorySuggestion, { params: { key } });
        if (workspace !== current) return false;
        notice.value = "Suggestion dismissed.";
      }
      suggestions.value = suggestions.peek().filter((entry) => entry.key !== key);
      return true;
    } catch (caught) {
      if (workspace === current) error.value = errorMessage(caught);
      return false;
    } finally {
      busy.value = false;
    }
  }

  return {
    suggestions,
    busy,
    error,
    notice,
    load,
    accept: (key: CategorySuggestion["key"]) => act(key, true),
    dismiss: (key: CategorySuggestion["key"]) => act(key, false),
  };
});
export type CategorySuggestionsModel = InstanceType<typeof CategorySuggestionsModel>;
