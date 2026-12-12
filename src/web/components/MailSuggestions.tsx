import { useComputed, useModel, type ReadonlySignal } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { ArrowUpRight, CalendarDays, ListTodo } from "lucide-preact";
import type { Mail } from "../../core/contracts/mail.ts";
import type { SuggestedMail } from "../../core/mail-suggestions.ts";
import { eligibleSuggestionSource } from "../../core/mail-suggestions.ts";
import { MailSuggestionsModel, mailSuggestionReason } from "../../core/models/mail-suggestions.ts";
import { useServices } from "../services.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { usePressed } from "../lib/pressed.ts";

export function MailSuggestions({
  source,
  locked,
  linkedEvent,
  linkedTask,
  openTask,
  openEvent,
}: {
  source: ReadonlySignal<Mail | null>;
  locked: () => boolean;
  linkedEvent: () => boolean;
  linkedTask: () => boolean;
  openTask: (source: SuggestedMail) => boolean;
  openEvent: (source: SuggestedMail) => boolean;
}) {
  const { api, session, organizations, integrations } = useServices();
  const capabilities = useComputed(() => {
    const available = integrations.suggestionCapabilities.value;
    return {
      task: available.task && !linkedTask(),
      taskDueDate: available.taskDueDate,
      calendar: available.calendar && !linkedEvent(),
    };
  });
  const context = useComputed(() => {
    const user = session.user.value,
      org = organizations.activeId.value,
      role = organizations.myRole.value,
      message = source.value,
      version = session.revision.value;
    const status = session.status.value,
      pending = session.pending.value,
      orgStatus = organizations.status.value,
      switching = organizations.switching.value,
      isLocked = locked(),
      choices = capabilities.value;
    return user?.emailVerified &&
      org &&
      role &&
      message &&
      status === "signed-in" &&
      !pending &&
      orgStatus === "ready" &&
      !switching &&
      !isLocked &&
      eligibleSuggestionSource(message) &&
      (choices.task || choices.calendar) &&
      role.split(",").some((value) => ["owner", "admin"].includes(value.trim()))
      ? {
          key: JSON.stringify([
            user.id,
            org,
            role,
            version,
            message.id,
            message.subject,
            message.text,
            message.receivedAt,
            message.contentTruncated,
          ]),
          mailId: message.id,
          source: message,
        }
      : null;
  });
  const model = useModel(() => new MailSuggestionsModel(api, context, capabilities));
  const pressed = usePressed();
  const canAnalyze = useComputed(
    () =>
      model.facts.receipt.value?.reason === "missing_evidence" ||
      model.facts.receipt.value?.state === "pending",
  );
  function review(id: "task" | "event") {
    return model.review(id, (proposal) => {
      const message = context.peek()?.source;
      if (!message || locked()) return false;
      const prepared: SuggestedMail = {
        ...message,
        suggestionQuotes: proposal.quotes,
        ...(proposal.id === "task"
          ? { suggestedTask: proposal.values }
          : { suggestedEvent: proposal.values }),
      };
      return proposal.id === "task" ? openTask(prepared) : openEvent(prepared);
    });
  }
  return (
    <Show when={context}>
      <section
        class="mail-suggestions"
        aria-label="Suggested next steps"
        aria-busy={model.facts.busy.value || model.reviewing.value}
      >
        <div class="suggestion-heading">
          <h3>Suggested next steps</h3>
          <Button
            variant="secondary"
            disabled={
              model.facts.busy.value ||
              model.reviewing.value ||
              Boolean(canAnalyze.value && !model.facts.canLoad.value)
            }
            // The facts also load on their own when a message opens; that is this button's work too.
            busy={model.facts.busy.value && !model.reviewing.value}
            onClick={() => void (canAnalyze.peek() ? model.facts.load() : model.facts.check())}
          >
            {canAnalyze.value ? "Find next steps" : "Check next steps"}
          </Button>
        </div>
        <Show when={model.facts.error}>{(message) => <Alert>{message}</Alert>}</Show>
        <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
        <Show when={() => model.facts.unconfirmed.value && !model.facts.busy.value}>
          <p role="status">We couldn't confirm the analysis. Check it before trying again.</p>
        </Show>
        <Show
          when={() =>
            !model.facts.busy.value &&
            !model.facts.unconfirmed.value &&
            model.suggestions.value.length === 0
          }
        >
          <p class="suggestion-empty">
            {canAnalyze.value
              ? "Find outstanding tasks and confirmed meetings for your connected tools. Review every draft before saving."
              : model.facts.receipt.value?.state === "ready"
                ? "No confirmed next steps for your connected tools."
                : mailSuggestionReason(model.facts.receipt.value?.reason ?? null)}
          </p>
        </Show>
        <For each={model.suggestions}>
          {(proposal) => (
            <div class="suggestion-row">
              <div class="suggestion-title">
                {proposal.id === "event" ? (
                  <CalendarDays size={17} aria-hidden="true" />
                ) : (
                  <ListTodo size={17} aria-hidden="true" />
                )}
                <strong>{proposal.values.title}</strong>
                <span>{proposal.destination}</span>
              </div>
              <p>{proposal.reason}</p>
              <details>
                <summary>Source phrases</summary>
                {proposal.quotes.map((quote) => (
                  <blockquote key={quote}>“{quote}”</blockquote>
                ))}
              </details>
              <button
                class="quiet-button"
                disabled={model.facts.busy.value || model.reviewing.value}
                aria-busy={pressed.busy(proposal.id, model.reviewing.value) || undefined}
                onClick={() => void pressed.press(proposal.id, () => review(proposal.id))}
              >
                {proposal.label}
                <ArrowUpRight size={15} aria-hidden="true" />
              </button>
            </div>
          )}
        </For>
      </section>
    </Show>
  );
}
