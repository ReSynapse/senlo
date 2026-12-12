import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import type { ApiClient } from "../api/client.ts";
import { errorMessage } from "../api/client.ts";
import { getMailNextSteps } from "../contracts/mail-next-steps.ts";
import type { Mail } from "../contracts/mail.ts";
import {
  eligibleSuggestionSource,
  mailSuggestions,
  type MailSuggestion,
  type SuggestionCapabilities,
} from "../mail-suggestions.ts";
import type { MailDetailsContext } from "./mail-details.ts";
import { MailNextStepsModel } from "./mail-next-steps.ts";
export function mailSuggestionReason(reason: string | null) {
  const messages: Record<string, string> = {
    processing: "Analysis is in progress. Check its result before continuing.",
    budget_wait: "The workspace analysis budget is temporarily used up. Check later.",
    source_changed: "The message changed. Its earlier suggestions are no longer available.",
    stale_evidence:
      "The message or analysis settings changed. Earlier suggestions are no longer available.",
    provider_unavailable: "Mail analysis is unavailable. Create a task or event manually.",
    missing_value: "No confirmed task or meeting details were found.",
  };
  return (
    messages[reason ?? ""] ?? "No reliable next steps are available. Review this email manually."
  );
}
export interface MailSuggestionsContext extends MailDetailsContext {
  source: Mail;
}
export const MailSuggestionsModel = createModel(
  (
    api: ApiClient,
    context: ReadonlySignal<MailSuggestionsContext | null>,
    capabilities: ReadonlySignal<SuggestionCapabilities>,
  ) => {
    const facts = new MailNextStepsModel(api, context),
      reviewing = signal(false),
      error = signal<string | null>(null);
    let controller = new AbortController();
    const suggestions = computed(() =>
      context.value
        ? mailSuggestions(context.value.source, facts.receipt.value, capabilities.value)
        : [],
    );
    const queryScope = computed(() => {
      const scope = context.value,
        policy = capabilities.value;
      return scope
        ? JSON.stringify([
            scope.key,
            scope.mailId,
            policy.task,
            policy.taskDueDate,
            policy.calendar,
          ])
        : null;
    });
    effect(() => {
      void queryScope.value;
      const scope = context.peek(),
        policy = capabilities.peek();
      controller.abort();
      controller = new AbortController();
      reviewing.value = false;
      error.value = null;
      if (scope && (policy.task || policy.calendar) && eligibleSuggestionSource(scope.source))
        void facts.check();
      return () => controller.abort();
    });
    // Nested model effects are owned by this createModel construction scope.
    async function review(id: MailSuggestion["id"], open: (suggestion: MailSuggestion) => boolean) {
      const scope = context.peek(),
        frozen = facts.receipt.peek(),
        proposal = suggestions.peek().find((row) => row.id === id);
      if (
        !scope ||
        !frozen ||
        !proposal ||
        reviewing.peek() ||
        facts.busy.peek() ||
        facts.unconfirmed.peek()
      )
        return false;
      const request = controller,
        key = scope.key,
        choices = JSON.stringify(capabilities.peek());
      const current = () =>
        !request.signal.aborted &&
        context.peek()?.key === key &&
        JSON.stringify(capabilities.peek()) === choices;
      reviewing.value = true;
      error.value = null;
      try {
        const result = await api.call(getMailNextSteps, {
          params: { id: scope.mailId },
          query: { extractionId: frozen.extractionId ?? undefined },
          signal: request.signal,
        });
        if (!current()) return false;
        if (JSON.stringify(result.facts) !== JSON.stringify(frozen)) {
          await facts.check();
          if (current()) error.value = "The source facts changed. Review the current suggestions.";
          return false;
        }
        const selected = mailSuggestions(scope.source, result.facts, capabilities.peek()).find(
          (row) => row.id === id,
        );
        if (!selected || !current()) return false;
        return open(selected);
      } catch (caught) {
        if (current()) error.value = errorMessage(caught);
        return false;
      } finally {
        if (!request.signal.aborted && context.peek()?.key === key) reviewing.value = false;
      }
    }
    return { facts, suggestions, reviewing, error, review };
  },
);
export type MailSuggestionsModel = InstanceType<typeof MailSuggestionsModel>;
