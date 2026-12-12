import { useSignal, type Signal } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import {
  CalendarDays,
  Ellipsis,
  Filter,
  Forward,
  Mail as MailIcon,
  MessageCircle,
  PenLine,
  Reply,
  ReplyAll,
  ShieldAlert,
  Sparkles,
  UserX,
} from "lucide-preact";
import type { SuggestedMail } from "../../../core/mail-suggestions.ts";
import type { Mail as Message } from "../../../core/contracts/mail.ts";
import type { ChatSummaryModel } from "../../../core/models/chat-summary.ts";
import type { MailModel } from "../../../core/models/mail.ts";
import { filterLikeHref } from "../../../core/models/mail-filters.ts";
import { ActionMenu } from "../../components/ActionMenu.tsx";
import { ConfirmationDialog } from "../../components/ConfirmationDialog.tsx";
import { showRoute } from "../../lib/surfaces.ts";
import { useServices } from "../../services.ts";

/**
 * Reply, Reply all and the message's other actions, at the right of the reader's
 * sticky toolbar. The reply bar at the foot of the reader stays the main way to
 * answer; these keep Reply all and the menu one click away while reading.
 */
export function ReaderActions({
  model,
  message,
  editingDraft,
  summary,
  notionSource,
  newMessage,
  createCalendarEvent,
}: {
  model: MailModel;
  message: Message;
  editingDraft: boolean;
  summary: ChatSummaryModel;
  notionSource: Signal<SuggestedMail | null>;
  newMessage: (message?: Message, isReply?: boolean | "all" | "forward") => unknown;
  createCalendarEvent: (source: SuggestedMail) => void;
}) {
  const { organizations, integrations } = useServices();
  const blocking = useSignal(false);
  // While the editor holds this draft, Edit draft would repeat it.
  if (editingDraft) return null;
  const draft = message.folder === "drafts";
  // The toolbar's Mark as spam condition; Block sender also skips sample mail (ADR 0165).
  const spamAllowed =
    message.originFolder === "inbox" &&
    message.deliveryState === "idle" &&
    message.folder !== "sent" &&
    message.folder !== "drafts";
  const blockable = spamAllowed && !message.isDemo;
  return (
    <div class="reader-actions">
      <button
        class="icon-button has-tip"
        aria-label={draft ? "Edit draft" : "Reply"}
        data-tip={draft ? "Edit draft" : "Reply"}
        disabled={draft && message.deliveryState !== "idle"}
        onClick={() => newMessage(message, !draft)}
      >
        {draft ? <PenLine size={18} /> : <Reply size={18} />}
      </button>
      <Show when={() => !draft}>
        <button
          class="icon-button has-tip reply-all-action"
          aria-label="Reply all"
          data-tip="Reply all"
          onClick={() => newMessage(message, "all")}
        >
          <ReplyAll size={18} />
        </button>
        <button
          class="icon-button has-tip forward-action"
          aria-label="Forward"
          data-tip="Forward"
          onClick={() => newMessage(message, "forward")}
        >
          <Forward size={18} />
        </button>
      </Show>
      <ActionMenu
        key={message.id}
        label="More actions"
        icon={<Ellipsis size={18} aria-hidden="true" />}
        class="mail-more-actions"
      >
        {(close) => (
          <>
            {/* Phones keep Forward here; their toolbar has no room for it. */}
            <Show when={() => !draft}>
              <button
                type="button"
                class="forward-menu-item"
                onClick={() => {
                  close();
                  newMessage(message, "forward");
                }}
              >
                <Forward size={15} aria-hidden="true" />
                Forward
              </button>
              {/* Phones file read state and spam here; the toolbar keeps Back, Trash and Reply. */}
              <button
                type="button"
                class="phone-menu-item"
                disabled={model.busy.value}
                onClick={() => {
                  close();
                  void model.patch(message.id, { unread: !message.unread });
                }}
              >
                <MailIcon size={15} aria-hidden="true" />
                {message.unread ? "Mark as read" : "Mark as unread"}
              </button>
            </Show>
            <Show when={() => spamAllowed}>
              <button
                type="button"
                class="phone-menu-item"
                disabled={model.busy.value || model.status.value !== "ready"}
                onClick={() => {
                  close();
                  void model.setSpam(message, message.spamVerdict === "spam" ? "not_spam" : "spam");
                }}
              >
                <ShieldAlert size={15} aria-hidden="true" />
                {message.spamVerdict === "spam" ? "Not spam" : "Mark as spam"}
              </button>
            </Show>
            <button
              type="button"
              onClick={() => {
                close();
                createCalendarEvent(message);
              }}
            >
              <CalendarDays size={15} aria-hidden="true" />
              Create event
            </button>
            {showRoute("/app/chat") && !message.isDemo && (
              <button
                type="button"
                onClick={() => {
                  close();
                  void summary.start();
                }}
              >
                <Sparkles size={15} aria-hidden="true" />
                Summarize
              </button>
            )}
            {showRoute("/app/chat") && (
              <a href={`/app/chat?mail=${encodeURIComponent(message.id)}`} onClick={close}>
                <MessageCircle size={15} aria-hidden="true" />
                Ask about this
              </a>
            )}
            {/* Owners and admins change automations (ADR 0233, 0251); the link carries only the message ID. */}
            {organizations.canManage.value &&
              message.originFolder === "inbox" &&
              message.folder !== "drafts" &&
              !message.isDemo && (
                <a href={filterLikeHref(message.id)} onClick={close}>
                  <Filter size={15} aria-hidden="true" />
                  Automate messages like this
                </a>
              )}
            {blockable && (
              <button
                type="button"
                onClick={() => {
                  close();
                  blocking.value = true;
                }}
              >
                <UserX size={15} aria-hidden="true" />
                Block sender
              </button>
            )}
            <For each={integrations.mailActions}>
              {(entry) =>
                entry.action.kind === "notion-task" ? (
                  <button
                    type="button"
                    onClick={() => {
                      close();
                      if (notionSource.peek()) {
                        document.querySelector<HTMLElement>(".notion-inline input")?.focus();
                        return;
                      }
                      notionSource.value = message;
                    }}
                  >
                    {entry.action.label}
                  </button>
                ) : (
                  <a href={entry.action.href} onClick={close}>
                    {entry.action.label}
                  </a>
                )
              }
            </For>
            {showRoute("/app/integrations") && (
              <>
                <hr />
                <a href="/app/integrations" onClick={close}>
                  Manage integrations
                </a>
              </>
            )}
          </>
        )}
      </ActionMenu>
      <Show when={blocking}>
        <ConfirmationDialog
          title="Block sender?"
          confirmLabel="Block"
          busy={model.busy.value}
          // The outcome, or why it failed, shows where Mark as spam's does.
          confirm={() => void model.blockSender(message).finally(() => (blocking.value = false))}
          cancel={() => (blocking.value = false)}
        >
          <p>
            Later mail from <strong class="break-all">{message.from}</strong> goes straight to Spam,
            and this message moves there now. You can unblock them in Mail settings.
          </p>
        </ConfirmationDialog>
      </Show>
    </div>
  );
}
