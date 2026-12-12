import { Show } from "@preact/signals/utils";
import { Sparkles } from "lucide-preact";
import type { ChatSummaryModel } from "../../core/models/chat-summary.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { ChatAnswer } from "./ChatAnswer.tsx";

/**
 * The reader's "Summarize" card. It first says how many messages go to which
 * model; only Summarize sends them. The summary is text, cites messages as
 * [n] and is gone when the card closes.
 */
export function ThreadSummary({
  model,
  mailIds,
}: {
  model: ChatSummaryModel;
  /** Read when the card renders and when Summarize is pressed. */
  mailIds: () => string[];
}) {
  const settings = model.settings;
  const count = () => mailIds().length;
  return (
    <Show when={model.open}>
      <section aria-label="Summary" class="thread-summary">
        <span class="thread-summary-label">
          <Sparkles size={14} aria-hidden="true" /> Summary
        </span>
        <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
        <Show when={() => settings.value?.enabled === false}>
          <p>AI chat is not available yet.</p>
        </Show>
        <Show when={() => settings.value?.enabled && settings.value.mailAi === false}>
          <p>AI for mail is off, so mail cannot be summarized.</p>
        </Show>
        <Show
          when={model.summary}
          fallback={
            <Show when={() => settings.value?.enabled && settings.value.mailAi}>
              <p>
                {count() === 1 ? "This message goes" : `These ${count()} messages go`} to{" "}
                <strong>{settings.value?.modelName}</strong> on {settings.value?.provider}.{" "}
                {settings.value?.retention}
              </p>
            </Show>
          }
        >
          {(summary) => (
            <>
              <ChatAnswer
                text={summary.text}
                sources={summary.sources.map((id) => ({ id }))}
                unverifiedLinks={summary.unverifiedLinks}
              />
              <p class="thread-summary-note">
                By {settings.value?.modelName} · not saved
                {summary.omitted ? ` · ${summary.omitted} older left out to fit` : ""}
              </p>
            </>
          )}
        </Show>
        <div class="thread-summary-actions">
          <Show
            when={() => !model.summary.value && settings.value?.enabled && settings.value.mailAi}
          >
            <Button busy={model.busy.value} onClick={() => void model.confirm(mailIds())}>
              Summarize
            </Button>
          </Show>
          <Button variant="ghost" onClick={() => model.close()}>
            {model.summary.value ? "Close" : "Cancel"}
          </Button>
        </div>
      </section>
    </Show>
  );
}
