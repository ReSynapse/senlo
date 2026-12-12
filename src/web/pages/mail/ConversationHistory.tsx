import { useModel, useSignal, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { MailAttachments } from "../../components/MailAttachments.tsx";
import { MailHeaders } from "../../components/MailHeaders.tsx";
import { MailBody } from "../../components/MailBody.tsx";
import { MailOriginal } from "../../components/MailOriginal.tsx";
import { AttachmentsModel } from "../../../core/models/attachments.ts";
import type { Mail as Message } from "../../../core/contracts/mail.ts";
import { previewText } from "../../../core/mail-quote.ts";
import { ChevronDown, ChevronUp } from "lucide-preact";
import { looksLikePerson, personTone, streamAuthor } from "../../../core/mail-stream.ts";
import { useServices } from "../../services.ts";
import { dateLabel, initials, timeLabel } from "./format.ts";

export function ConversationHistory({
  messages,
  context,
  ownAddress,
  counterparts,
}: {
  messages: readonly Message[];
  context: string | null;
  /** The reader's only address: mail sent just to it needs no recipients line. */
  ownAddress?: string;
  /** The conversation's other senders, lower-cased (MailHeaders). */
  counterparts?: readonly string[];
}) {
  return (
    <div class="conversation-history">
      <For each={messages} getKey={(message) => message.id}>
        {(message) => (
          <ConversationHistoryMessage
            message={message}
            context={context}
            ownAddress={ownAddress}
            counterparts={counterparts}
          />
        )}
      </For>
    </div>
  );
}
function ConversationHistoryMessage({
  message,
  context,
  ownAddress,
  counterparts,
}: {
  message: Message;
  context: string | null;
  ownAddress?: string;
  counterparts?: readonly string[];
}) {
  const { api } = useServices();
  const files = useModel(() => new AttachmentsModel(api));
  const expanded = useSignal(false);
  const theirs = streamAuthor(message) === "theirs";
  const author = theirs ? message.senderName || message.from : "You";
  useSignalEffect(() =>
    files.setContext(expanded.value ? context : null, expanded.value ? message.id : null),
  );
  // Their messages carry the sender's avatar in every state; yours carry none.
  const avatar = theirs ? (
    <span
      class={`sender-avatar large ${personTone(message.from)} ${
        looksLikePerson(message.senderName, message.from) ? "" : "is-service"
      }`}
    >
      {initials(message.senderName || message.from)}
    </span>
  ) : null;
  const time = (
    <time dateTime={message.receivedAt}>
      {dateLabel(message.receivedAt)} · {timeLabel(message.receivedAt)}
    </time>
  );
  return (
    <details
      class={`conversation-message stream-${streamAuthor(message)}`}
      onToggle={(event) => (expanded.value = event.currentTarget.open)}
    >
      {/* Collapsed: one line. Opened: the open message's header, the words below it. */}
      <summary title={expanded.value ? "Collapse" : undefined}>
        <Show
          when={expanded}
          fallback={
            // One line: their face, the words in a bubble led by who said them, then when.
            <span class="history-row">
              {avatar}
              <span class="history-preview">
                <span>
                  <strong>{author}</strong>
                  {/* Phones fold the time into the bubble, after the name. */}
                  <time class="history-time" dateTime={message.receivedAt}>
                    {timeLabel(message.receivedAt)}
                  </time>{" "}
                  {previewText(message.text).replace(/:\n/g, ": ").replaceAll("\n", " · ")}
                </span>
              </span>
              {time}
              <ChevronDown class="history-chevron" size={14} aria-hidden="true" />
            </span>
          }
        >
          <span class="sender-detail">
            {avatar}
            <span class="sender-lines">
              <span class="sender-name-line" title={theirs ? message.from : undefined}>
                <strong>{author}</strong>
                {time}
                <ChevronUp class="history-chevron" size={14} aria-hidden="true" />
              </span>
              <span class="message-meta">
                <MailHeaders
                  message={message}
                  ownAddress={ownAddress}
                  counterparts={counterparts}
                />
              </span>
            </span>
          </span>
        </Show>
      </summary>
      <Show when={expanded}>
        <MailBody key={message.id} message={message} />
        <Show when={() => message.hasOriginal && Boolean(message.contentTruncated)}>
          <MailOriginal model={files} />
        </Show>
        <MailAttachments model={files} />
      </Show>
    </details>
  );
}
