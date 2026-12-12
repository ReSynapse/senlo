import type { SuggestedMail } from "../../../core/mail-suggestions.ts";
import type { ReadonlySignal, Signal } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { InlinePanel } from "../../components/InlinePanel.tsx";
import { MailComposer } from "../../components/MailComposer.tsx";
import { announceHeld } from "../../components/HeldSend.tsx";
import type { CalendarEvent, Mail as Message } from "../../../core/contracts/mail.ts";
import type { AttachmentsModel } from "../../../core/models/attachments.ts";
import type { CalendarModel } from "../../../core/models/calendar.ts";
import type { ComposerModel } from "../../../core/models/composer.ts";
import type { MailConversationsModel } from "../../../core/models/mail-conversations.ts";
import type { MailModel } from "../../../core/models/mail.ts";
import { revealMessage } from "./reader-scroll.ts";
import { lazyPage } from "../../lib/lazy-page.ts";
import { withTemporal } from "../../lib/temporal.ts";

// Task and event editors load when a person opens one.
const NotionTask = lazyPage(() =>
  import("../../components/NotionTask.tsx").then((m) => m.NotionTask),
);
const EventComposer = lazyPage(
  withTemporal(() => import("./EventComposer.tsx").then((m) => m.EventComposer)),
);

/** Inline editors below the conversation: Notion task, linked event or the reply composer. */
export function ReaderEditors({
  model,
  calendar,
  composer,
  conversations,
  draftFiles,
  filesBlockSend,
  replySource,
  notionSource,
  eventOpen,
  editingEvent,
  eventSource,
}: {
  model: MailModel;
  calendar: CalendarModel;
  composer: ComposerModel;
  conversations: MailConversationsModel;
  draftFiles: AttachmentsModel;
  filesBlockSend: ReadonlySignal<boolean>;
  replySource: ReadonlySignal<Message | null>;
  notionSource: Signal<SuggestedMail | null>;
  eventOpen: Signal<boolean>;
  editingEvent: Signal<CalendarEvent | null>;
  eventSource: Signal<SuggestedMail | null>;
}) {
  return (
    <>
      <Show when={notionSource}>
        <InlinePanel
          className="notion-inline"
          title="Notion task"
          close={() => {
            notionSource.value = null;
            revealMessage();
          }}
        >
          <p class="form-help">From: {notionSource.value?.subject || "(No subject)"}</p>
          <NotionTask source={notionSource} />
        </InlinePanel>
      </Show>
      <Show when={eventOpen}>
        <EventComposer
          inline
          model={calendar}
          existing={editingEvent.value}
          source={eventSource.value}
          close={() => {
            eventOpen.value = false;
            revealMessage();
          }}
          saved={() => void model.reloadLinkedEvents()}
        />
      </Show>
      <Show when={() => !eventOpen.value && !notionSource.value}>
        <MailComposer
          key={composer.navigationKey.value || "recovery"}
          model={model}
          composer={composer}
          draftFiles={draftFiles}
          filesBlockSend={filesBlockSend}
          source={replySource.value}
          participants={
            replySource.value
              ? conversations.descriptions.value.get(replySource.value.id)?.participants ||
                (conversations.messages.value.some((row) => row.id === replySource.value?.id)
                  ? conversations.selected.value?.participants || null
                  : null)
              : null
          }
          inConversation={Boolean(
            replySource.value &&
            conversations.messages.value.some((row) => row.id === replySource.value?.id) &&
            conversations.messages.value.some((row) => row.id === model.selectedId.value),
          )}
          onMessage={model.open}
          onHeld={announceHeld}
        />
      </Show>
    </>
  );
}
