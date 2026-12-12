import { Show } from "@preact/signals/utils";
import { Filter, ShieldAlert } from "lucide-preact";
import type { Mail } from "../../core/contracts/mail.ts";
import type { MailModel } from "../../core/models/mail.ts";
import { usePressed } from "../lib/pressed.ts";

/** A calm line on mail the filter moved, with the one action that undoes it. */
export function AutomaticSpamNotice({ model, message }: { model: MailModel; message: Mail }) {
  const pressed = usePressed();
  return (
    <Show
      when={() =>
        message.folder === "spam" &&
        message.spamVerdict === "spam" &&
        message.spamSource === "automatic" &&
        message.deliveryState === "idle"
      }
    >
      <p class="spam-moved">
        <ShieldAlert size={14} aria-hidden="true" />
        <span>Moved to Spam automatically.</span>
        <button
          class="text-button"
          disabled={model.busy.value || model.status.value !== "ready"}
          aria-busy={pressed.busy("not-spam", model.busy.value) || undefined}
          onClick={() => void pressed.press("not-spam", () => model.setSpam(message, "not_spam"))}
        >
          Not spam
        </button>
      </p>
    </Show>
  );
}

/** The quiet line on a message a filter acted on when it arrived (ADR 0233). */
export function FilteredNotice({ message }: { message: Mail }) {
  return (
    <Show when={() => Boolean(message.filterId) && message.folder !== "spam"}>
      <p class="spam-moved">
        <Filter size={14} aria-hidden="true" />
        <span>An automation handled this message.</span>
        <a class="text-button" href="/app/automations">
          Automations
        </a>
      </p>
    </Show>
  );
}
