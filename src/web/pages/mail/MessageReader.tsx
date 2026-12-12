import type { SuggestedMail } from "../../../core/mail-suggestions.ts";
import { useComputed, useModel, type ReadonlySignal, type Signal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import type { RefObject } from "preact";
import { ChatSummaryModel } from "../../../core/models/chat-summary.ts";
import { useServices } from "../../services.ts";
import { ReaderActions } from "./ReaderActions.tsx";
import { Show } from "@preact/signals/utils";
import { ArrowLeft } from "lucide-preact";
import { ReSynapseMark } from "../../components/BrandMark.tsx";
import { Loading } from "../../components/Loading.tsx";
import type { CalendarEvent, Mail as Message } from "../../../core/contracts/mail.ts";
import type { AttachmentsModel } from "../../../core/models/attachments.ts";
import type { CalendarModel } from "../../../core/models/calendar.ts";
import type { ComposerModel } from "../../../core/models/composer.ts";
import type { MailConversationsModel } from "../../../core/models/mail-conversations.ts";
import type { MailSendRecoveryModel } from "../../../core/models/mail-send-recovery.ts";
import type { MailModel } from "../../../core/models/mail.ts";
import { MessageArticle } from "./MessageArticle.tsx";
import { ReaderEditors } from "./ReaderEditors.tsx";
import { ReaderToolbar } from "./ReaderToolbar.tsx";
import { singleKeyShortcuts } from "../../lib/keyboard-preferences.ts";
import { settle, slide, trackSwipe, unslide } from "../../lib/swipe.ts";

export function MessageReader({
  model,
  calendar,
  composer,
  conversations,
  earlierMessages,
  laterMessages,
  compositionContext,
  readerFiles,
  draftFiles,
  filesBlockSend,
  deliveryRecovery,
  replySource,
  reviewDeletion,
  canErase,
  notionSource,
  eventOpen,
  editingEvent,
  eventSource,
  closeConversation,
  newMessage,
  createCalendarEvent,
  editCalendarEvent,
}: {
  model: MailModel;
  calendar: CalendarModel;
  composer: ComposerModel;
  conversations: MailConversationsModel;
  earlierMessages: ReadonlySignal<Message[]>;
  laterMessages: ReadonlySignal<Message[]>;
  compositionContext: ReadonlySignal<string | null>;
  readerFiles: AttachmentsModel;
  draftFiles: AttachmentsModel;
  filesBlockSend: ReadonlySignal<boolean>;
  deliveryRecovery: MailSendRecoveryModel;
  replySource: ReadonlySignal<Message | null>;
  reviewDeletion: (message: Message) => void;
  canErase: ReadonlySignal<boolean>;
  notionSource: Signal<SuggestedMail | null>;
  eventOpen: Signal<boolean>;
  editingEvent: Signal<CalendarEvent | null>;
  eventSource: Signal<SuggestedMail | null>;
  closeConversation: () => void;
  newMessage: (message?: Message, isReply?: boolean | "all" | "forward" | "unsubscribe") => unknown;
  createCalendarEvent: (source: SuggestedMail) => void;
  editCalendarEvent: (event: CalendarEvent) => Promise<void>;
}) {
  const compose = composer.opened;
  const { api } = useServices();
  const summary = useModel(() => new ChatSummaryModel(api));
  // A summary belongs to the conversation it was asked for.
  const selectedId = model.selectedId.value;
  useEffect(() => () => summary.close(), [summary, selectedId]);
  // The open draft is being written, not read: the editor replaces its read-only copy.
  // A newer stored version (an agent revision during unsaved edits) stays visible.
  const editingDraft = useComputed(() => {
    const selected = model.selected.value;
    return Boolean(
      compose.value &&
      selected?.folder === "drafts" &&
      composer.draftId.value === selected.id &&
      (composer.savedText.value === selected.text ||
        composer.reviewedDraft.value?.sendRevision === selected.sendRevision),
    );
  });
  const reader = useRef<HTMLElement>(null);
  useSwipeBack(reader, model, closeConversation);
  return (
    <section
      ref={reader}
      class={`message-reader ${compose.value && !model.selectedId.value ? "writing-new" : ""} ${editingDraft.value ? "editing-draft" : ""}`}
      aria-label="Message reader"
    >
      <div class="conversation-scroll-area">
        <Show
          when={model.selected}
          fallback={
            model.opening.value ? (
              <>
                <div class="reader-toolbar">
                  <button
                    class="mobile-back icon-button has-tip"
                    aria-label="Back to inbox"
                    data-tip="Back"
                    onClick={closeConversation}
                  >
                    <ArrowLeft size={18} />
                  </button>
                </div>
                <Loading label="Opening message…" class="reader-opening" />
              </>
            ) : (
              <ReaderEmpty compose={compose} />
            )
          }
        >
          {(message) => (
            <>
              <ReaderToolbar
                model={model}
                message={message}
                reviewDeletion={reviewDeletion}
                canErase={canErase}
                closeConversation={closeConversation}
                actions={
                  <ReaderActions
                    model={model}
                    message={message}
                    editingDraft={editingDraft.value}
                    summary={summary}
                    notionSource={notionSource}
                    newMessage={newMessage}
                    createCalendarEvent={createCalendarEvent}
                  />
                }
              />
              <MessageArticle
                model={model}
                message={message}
                conversations={conversations}
                earlierMessages={earlierMessages}
                laterMessages={laterMessages}
                compositionContext={compositionContext}
                editingDraft={editingDraft}
                readerFiles={readerFiles}
                deliveryRecovery={deliveryRecovery}
                notionSource={notionSource}
                newMessage={newMessage}
                createCalendarEvent={createCalendarEvent}
                editCalendarEvent={editCalendarEvent}
                summary={summary}
                editorsLocked={() =>
                  eventOpen.value || Boolean(notionSource.value) || composer.saving.value
                }
              />
            </>
          )}
        </Show>
      </div>
      <ReaderEditors
        model={model}
        calendar={calendar}
        composer={composer}
        conversations={conversations}
        draftFiles={draftFiles}
        filesBlockSend={filesBlockSend}
        replySource={replySource}
        notionSource={notionSource}
        eventOpen={eventOpen}
        editingEvent={editingEvent}
        eventSource={eventSource}
      />
    </section>
  );
}

/**
 * On a phone the reader covers the list; swiping it right goes back, like its Back
 * button. Message frames hold their own touches, so each loaded frame is followed too.
 */
function useSwipeBack(
  reader: RefObject<HTMLElement | null>,
  model: MailModel,
  closeConversation: () => void,
) {
  const close = useRef(closeConversation);
  close.current = closeConversation;
  useEffect(() => {
    const surface = reader.current;
    if (!surface) return;
    const handlers = {
      enabled: () =>
        Boolean(model.selectedId.peek()) && window.matchMedia("(max-width: 760px)").matches,
      width: () => surface.offsetWidth,
      move: (dx: number) => slide(surface, dx),
      end: (commit: boolean) =>
        commit
          ? settle(surface, "100%", () => {
              close.current();
              unslide(surface);
            })
          : settle(surface, 0, () => unslide(surface)),
    };
    const frames = new Map<Document, () => void>();
    const follow = (frame: HTMLIFrameElement) => {
      let doc: Document | null = null;
      try {
        doc = frame.contentDocument;
      } catch {
        return;
      }
      if (!doc || frames.has(doc)) return;
      for (const [old, stop] of frames)
        if (!old.defaultView) {
          stop();
          frames.delete(old);
        }
      frames.set(doc, trackSwipe(doc, handlers));
    };
    const onLoad = (event: Event) => {
      if (event.target instanceof HTMLIFrameElement) follow(event.target);
    };
    const stop = trackSwipe(surface, handlers);
    // `load` does not bubble, but it passes the reader on its way to the frame.
    surface.addEventListener("load", onLoad, true);
    for (const frame of surface.querySelectorAll<HTMLIFrameElement>("iframe.email-frame"))
      follow(frame);
    return () => {
      stop();
      surface.removeEventListener("load", onLoad, true);
      for (const stopFrame of frames.values()) stopFrame();
    };
  }, [reader, model]);
}

function ReaderEmpty({ compose }: { compose: ReadonlySignal<boolean> }) {
  return (
    <div class={`reader-empty ${compose.value ? "composer-empty-hidden" : ""}`}>
      <div class="empty-cloud">
        <ReSynapseMark size={56} />
      </div>
      <h2>Choose a message to read</h2>
      <Show when={singleKeyShortcuts}>
        <div class="reader-shortcuts">
          <span>
            <kbd>C</kbd>Compose
          </span>
          <span>
            <kbd>/</kbd>Search
          </span>
        </div>
      </Show>
    </div>
  );
}
