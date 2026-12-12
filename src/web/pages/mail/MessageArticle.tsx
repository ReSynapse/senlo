import type { SuggestedMail } from "../../../core/mail-suggestions.ts";
import { MailSuggestions } from "../../components/MailSuggestions.tsx";
import { MailTasks } from "../../components/MailTasks.tsx";
import { useComputed, useModel, type ReadonlySignal, type Signal } from "@preact/signals";
import { eventCreationContext } from "../../../core/models/event-creation-context.ts";
import { TasksModel } from "../../../core/models/tasks.ts";
import { For, Show } from "@preact/signals/utils";
import { ArrowLeft, ArrowUpRight, CalendarDays, Tag } from "lucide-preact";
import type { ChatSummaryModel } from "../../../core/models/chat-summary.ts";
import { ThreadSummary } from "../../components/ThreadSummary.tsx";
import { Alert } from "../../components/Alert.tsx";
import { MailAttachments } from "../../components/MailAttachments.tsx";
import { MailInvitation } from "../../components/MailInvitation.tsx";
import { MailHeaders } from "../../components/MailHeaders.tsx";
import { MailBody } from "../../components/MailBody.tsx";
import { MailUnsubscribe } from "../../components/MailUnsubscribe.tsx";
import { MailOriginal } from "../../components/MailOriginal.tsx";
import { MailSendRecovery } from "../../components/MailSendRecovery.tsx";
import { HeldSendPanel } from "../../components/HeldSend.tsx";
import { AutomaticSpamNotice, FilteredNotice } from "../../components/MailSpamControls.tsx";
import type { CalendarEvent, Mail as Message } from "../../../core/contracts/mail.ts";
import {
  looksLikePerson,
  personTone,
  readerView,
  streamAuthor,
} from "../../../core/mail-stream.ts";
import type { AttachmentsModel } from "../../../core/models/attachments.ts";
import type { MailConversationsModel } from "../../../core/models/mail-conversations.ts";
import type { MailSendRecoveryModel } from "../../../core/models/mail-send-recovery.ts";
import type { MailModel } from "../../../core/models/mail.ts";
import { useServices } from "../../services.ts";
import { ConversationHistory } from "./ConversationHistory.tsx";
import { dateLabel, eventSummary, initials, timeLabel } from "./format.ts";

export function MessageArticle({
  model,
  message,
  conversations,
  earlierMessages,
  laterMessages,
  compositionContext,
  editingDraft,
  readerFiles,
  deliveryRecovery,
  notionSource,
  newMessage,
  createCalendarEvent,
  editCalendarEvent,
  editorsLocked,
  summary,
}: {
  model: MailModel;
  message: Message;
  conversations: MailConversationsModel;
  earlierMessages: ReadonlySignal<Message[]>;
  laterMessages: ReadonlySignal<Message[]>;
  compositionContext: ReadonlySignal<string | null>;
  editingDraft: ReadonlySignal<boolean>;
  readerFiles: AttachmentsModel;
  deliveryRecovery: MailSendRecoveryModel;
  notionSource: Signal<SuggestedMail | null>;
  editorsLocked: () => boolean;
  newMessage: (message?: Message, isReply?: boolean | "all" | "forward" | "unsubscribe") => unknown;
  createCalendarEvent: (source: SuggestedMail) => void;
  editCalendarEvent: (event: CalendarEvent) => Promise<void>;
  summary: ChatSummaryModel;
}) {
  const { api, session, organizations } = useServices();
  const scope = eventCreationContext(session, organizations);
  const taskContext = useComputed(() => {
    const authority = scope.value,
      user = session.user.value,
      source = model.selected.value,
      editing = notionSource.value;
    return authority && user?.emailVerified && source && !source.isDemo && !editing
      ? {
          ...authority,
          authorityKey: JSON.stringify([authority.authorityKey, source.id]),
          sourceMailId: source.id,
        }
      : null;
  });
  const tasks = useModel(() => new TasksModel(api, taskContext));
  /** The conversation's sent and received mail; unsent drafts stay out of a summary. */
  const summaryIds = () =>
    [...earlierMessages.peek(), message, ...laterMessages.peek()]
      .filter((item) => item.id === message.id || item.folder !== "drafts")
      .map((item) => item.id);
  const author = streamAuthor(message) === "theirs" ? message.senderName || message.from : "You";
  // The people on the other side of this conversation, for headers that would only name them.
  const counterparts = [...earlierMessages.value, message, ...laterMessages.value]
    .filter((item) => streamAuthor(item) === "theirs")
    .map((item) => item.from.toLowerCase());
  const chosenCategory = model.categories.value.find((cat) => cat.id === message.categoryId);
  // The model's unsure pick, offered while the message has no category (ADR 0219).
  const suggested = message.categoryId
    ? undefined
    : model.categories.value.find((cat) => cat.id === message.suggestedCategoryId);
  return (
    <article
      class={`message-article stream-${streamAuthor(message)} view-${readerView(model.categories.value, message)} ${
        // A draft with no conversation around it is all in the editor, subject included.
        editingDraft.value &&
        !message.replyToId &&
        !earlierMessages.value.length &&
        !laterMessages.value.length
          ? "standalone-draft"
          : ""
      }`}
    >
      <div class="subject-heading">
        <h2>{message.subject || "(No subject)"}</h2>
        <Show when={() => message.isDemo}>
          <span class="demo-label">Sample</span>
        </Show>
        {/* The chosen category keeps its list colour as a dot; with none, a quiet "Category" tag
            sits over the list. */}
        <label class={`reader-category ${chosenCategory ? "" : "is-empty"}`} title="Category">
          {chosenCategory ? (
            <span class={`category-dot ${chosenCategory.color}`} aria-hidden="true" />
          ) : (
            <>
              <Tag size={13} aria-hidden="true" />
              <span aria-hidden="true">Category</span>
            </>
          )}
          <select
            aria-label="Message category"
            value={message.categoryId || ""}
            disabled={model.busy.value}
            onChange={async (e) => {
              const select = e.currentTarget;
              const saved = await model.patch(message.id, { categoryId: select.value || null });
              // A refused change leaves the DOM on the rejected choice.
              if (!saved) select.value = message.categoryId || "";
            }}
          >
            <option value="">No category</option>
            <For each={model.categories}>{(cat) => <option value={cat.id}>{cat.name}</option>}</For>
          </select>
        </label>
        {suggested && (
          <button
            class="category-suggestion"
            title={`File under ${suggested.name}`}
            aria-label={`Use suggested category ${suggested.name}`}
            disabled={model.busy.value}
            onClick={() => void model.patch(message.id, { categoryId: suggested.id })}
          >
            <span class={`category-dot suggested ${suggested.color}`} />
            {suggested.name}?
          </button>
        )}
      </div>
      <ThreadSummary model={summary} mailIds={summaryIds} />
      <Show when={() => Boolean(conversations.selected.value?.parentMailId)}>
        <button
          class="quiet-button conversation-parent"
          onClick={() => void model.openById(conversations.selected.peek()!.parentMailId!)}
        >
          <ArrowLeft size={15} /> From group conversation
        </button>
      </Show>
      <Show when={conversations.nextCursor}>
        <button
          class="quiet-button"
          disabled={conversations.loadingEarlier.value}
          onClick={() => void conversations.earlier()}
        >
          Load earlier messages
        </button>
      </Show>
      {/* One error for a conversation that failed to load; its Try again also reloads the files. */}
      <Show when={conversations.error}>
        {(error) => (
          <div class="reader-alert">
            <Alert>
              {error}{" "}
              <button
                class="text-button"
                onClick={() => {
                  void conversations.refresh();
                  if (readerFiles.status.peek() === "error") void readerFiles.reload();
                }}
              >
                Try again
              </button>
            </Alert>
          </div>
        )}
      </Show>
      <ConversationHistory
        messages={earlierMessages.value}
        context={compositionContext.value}
        ownAddress={
          model.mailboxes.value.length === 1 ? model.mailboxes.value[0]!.address : undefined
        }
        counterparts={counterparts}
      />
      {/* While the editor holds this draft, its read-only copy and actions would repeat it. */}
      <Show when={() => !editingDraft.value}>
        <AutomaticSpamNotice key={`${message.id}-spam`} model={model} message={message} />
        <FilteredNotice key={`${message.id}-filter`} message={message} />
        <div class="sender-detail">
          {/* Yours need no face or address: "You" on your side of the column says it. */}
          <Show when={() => streamAuthor(message) === "theirs"}>
            <span
              class={`sender-avatar large ${personTone(message.from)} ${
                streamAuthor(message) === "theirs" &&
                !looksLikePerson(message.senderName, message.from)
                  ? "is-service"
                  : ""
              }`}
            >
              {initials(message.senderName || message.from)}
            </span>
          </Show>
          {/* Name, address and time share a line; recipients follow on the next, and a
              newsletter's Unsubscribe ends them. Both wrap inside this block on phones. */}
          <div class="sender-lines">
            <p class="sender-name-line">
              <strong>{author}</strong>
              <Show when={() => streamAuthor(message) === "theirs" && author !== message.from}>
                <small>{message.from}</small>
              </Show>
              <time dateTime={message.receivedAt}>
                {dateLabel(message.receivedAt)} · {timeLabel(message.receivedAt)}
              </time>
            </p>
            <div class="message-meta">
              <MailHeaders
                key={message.id}
                message={message}
                ownAddress={
                  model.mailboxes.value.length === 1 ? model.mailboxes.value[0]!.address : undefined
                }
                counterparts={counterparts}
              />
              <Show when={() => streamAuthor(message) === "theirs" && Boolean(message.unsubscribe)}>
                <MailUnsubscribe
                  key={`${message.id}-unsubscribe`}
                  model={model}
                  message={message}
                  writeMessage={() => newMessage(message, "unsubscribe")}
                />
              </Show>
            </div>
          </div>
        </div>
        <Show when={() => streamAuthor(message) === "draft"}>
          <p class="stream-draft-label">Draft · not sent</p>
        </Show>
        <MailInvitation
          key={`${message.id}-invitation`}
          mailId={message.id}
          files={readerFiles.files}
          onChanged={() => void model.reloadLinkedEvents()}
        />
        <MailBody key={message.id} message={message} />
        <Show when={() => message.hasOriginal && Boolean(message.contentTruncated)}>
          <MailOriginal model={readerFiles} />
        </Show>
        <MailAttachments
          key={message.id}
          model={readerFiles}
          quietError={Boolean(conversations.error.value)}
        />
      </Show>
      <ConversationHistory
        messages={laterMessages.value}
        context={compositionContext.value}
        ownAddress={
          model.mailboxes.value.length === 1 ? model.mailboxes.value[0]!.address : undefined
        }
        counterparts={counterparts}
      />
      <Show when={() => model.events.value.some((e) => e.sourceMailId === message.id)}>
        <div class="linked-events">
          <For each={() => model.events.value.filter((e) => e.sourceMailId === message.id)}>
            {(event) => (
              <button class="linked-event" onClick={() => void editCalendarEvent(event)}>
                <CalendarDays size={20} />
                <span>
                  <strong>{event.title}</strong>
                  <small>{eventSummary(event, event.timezone)}</small>
                </span>
                <ArrowUpRight size={17} />
              </button>
            )}
          </For>
          <Show when={model.linkedNextCursor}>
            <button class="text-button" onClick={() => void model.moreLinkedEvents()}>
              Load more linked events
            </button>
          </Show>
        </div>
      </Show>
      <MailTasks model={tasks} sourceId={() => taskContext.value?.sourceMailId ?? null} />
      <HeldSendPanel model={model} message={message} edit={(draft) => newMessage(draft, false)} />
      <MailSendRecovery
        model={deliveryRecovery}
        message={message}
        canManage={organizations.canManage.value}
      />
      <MailSuggestions
        source={model.selected}
        locked={editorsLocked}
        linkedEvent={() => model.events.value.some((event) => event.sourceMailId === message.id)}
        linkedTask={() => tasks.status.value !== "ready" || tasks.tasks.value.length > 0}
        openEvent={(source) => {
          if (editorsLocked()) return false;
          createCalendarEvent(source);
          return true;
        }}
        openTask={(source) => {
          if (editorsLocked()) return false;
          notionSource.value = source;
          return true;
        }}
      />
    </article>
  );
}
