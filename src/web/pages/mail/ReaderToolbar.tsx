import type { ReadonlySignal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { Show } from "@preact/signals/utils";
import {
  ArrowLeft,
  FileText,
  Inbox,
  Mail as MailIcon,
  Send,
  ShieldAlert,
  Star,
  Trash2,
} from "lucide-preact";
import type { Mail as Message } from "../../../core/contracts/mail.ts";
import type { MailModel } from "../../../core/models/mail.ts";
import { usePressed } from "../../lib/pressed.ts";

export function ReaderToolbar({
  model,
  message,
  reviewDeletion,
  canErase,
  closeConversation,
  actions,
}: {
  model: MailModel;
  message: Message;
  reviewDeletion: (message: Message) => void;
  /** Only owners and admins erase shared mail forever (ADR 0148). */
  canErase: ReadonlySignal<boolean>;
  closeConversation: () => void;
  /** Reply, Reply all and More actions, beside the star. */
  actions?: ComponentChildren;
}) {
  // The toolbar shares the mailbox's one busy flag; only the pressed action spins.
  const pressed = usePressed();
  // Once the subject scrolls under the toolbar, the toolbar names the conversation.
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const toolbar = bar.current;
    toolbar?.classList.remove("subject-away");
    const area = toolbar?.closest(".conversation-scroll-area");
    const heading = area?.querySelector(".message-article > .subject-heading");
    if (!toolbar || !area || !heading || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => toolbar.classList.toggle("subject-away", !entry!.isIntersecting),
      { root: area, rootMargin: `-${toolbar.offsetHeight}px 0px 0px 0px` },
    );
    observer.observe(heading);
    return () => observer.disconnect();
  }, [message.id]);
  const spinning = (name: string) => pressed.busy(name, model.busy.value) || undefined;
  const restoreLabel =
    message.originFolder === "drafts"
      ? "Restore draft"
      : message.originFolder === "sent"
        ? "Move to Sent"
        : message.spamVerdict === "spam"
          ? "Move to Spam"
          : "Move to inbox";
  return (
    <div class="reader-toolbar" ref={bar}>
      <button
        class="mobile-back icon-button has-tip"
        aria-label="Back to inbox"
        data-tip="Back"
        onClick={closeConversation}
      >
        <ArrowLeft size={18} />
      </button>
      <div>
        <Show when={() => message.folder === "trash"}>
          <button
            class="icon-button has-tip"
            aria-label={restoreLabel}
            data-tip={restoreLabel}
            disabled={model.busy.value}
            aria-busy={spinning("restore")}
            onClick={() => void pressed.press("restore", () => model.restore(message.id))}
          >
            {message.originFolder === "drafts" ? (
              <FileText size={18} />
            ) : message.originFolder === "sent" ? (
              <Send size={18} />
            ) : message.spamVerdict === "spam" ? (
              <ShieldAlert size={18} />
            ) : (
              <Inbox size={18} />
            )}
          </button>
        </Show>
        <Show
          when={() => message.folder === "trash"}
          fallback={
            <button
              class="icon-button has-tip trash-action"
              aria-label="Move message to trash"
              data-tip="Move to trash"
              disabled={model.busy.value}
              aria-busy={spinning("trash")}
              onClick={() =>
                void pressed.press("trash", () => model.patch(message.id, { folder: "trash" }))
              }
            >
              <Trash2 size={18} />
            </button>
          }
        >
          <Show when={canErase}>
            <button
              class="icon-button has-tip"
              aria-label="Delete forever"
              data-tip="Delete forever"
              disabled={model.busy.value}
              onClick={() => {
                reviewDeletion(message);
              }}
            >
              <Trash2 size={18} />
            </button>
          </Show>
        </Show>
        {/* A draft is yours; read and unread mean nothing for it. */}
        <Show when={() => message.folder !== "drafts"}>
          <button
            class="icon-button has-tip unread-action"
            aria-label={message.unread ? "Mark as read" : "Mark as unread"}
            data-tip={message.unread ? "Mark as read" : "Mark as unread"}
            disabled={model.busy.value}
            aria-busy={spinning("unread")}
            onClick={() =>
              void pressed.press("unread", () =>
                model.patch(message.id, { unread: !message.unread }),
              )
            }
          >
            <MailIcon size={18} />
          </button>
        </Show>
        <Show
          when={() =>
            message.originFolder === "inbox" &&
            message.deliveryState === "idle" &&
            message.folder !== "sent" &&
            message.folder !== "drafts"
          }
        >
          <button
            class={`icon-button has-tip spam-action ${message.spamVerdict === "spam" ? "is-spam" : ""}`}
            aria-label={message.spamVerdict === "spam" ? "Not spam" : "Mark as spam"}
            data-tip={message.spamVerdict === "spam" ? "Not spam" : "Mark as spam"}
            disabled={model.busy.value || model.status.value !== "ready"}
            aria-busy={spinning("spam")}
            onClick={() =>
              void pressed.press("spam", () =>
                model.setSpam(message, message.spamVerdict === "spam" ? "not_spam" : "spam"),
              )
            }
          >
            <ShieldAlert size={18} />
          </button>
        </Show>
      </div>
      <p class="reader-toolbar-title" aria-hidden="true">
        {message.subject || "(No subject)"}
      </p>
      <div class="reader-toolbar-end">
        {actions}
        {/* A draft is yours to finish, not to file: no star. */}
        <Show when={() => message.folder !== "drafts"}>
          <button
            class={`icon-button has-tip ${message.starred ? "is-starred" : ""}`}
            aria-label={message.starred ? "Unstar message" : "Star message"}
            data-tip={message.starred ? "Unstar" : "Star"}
            disabled={model.busy.value}
            aria-busy={spinning("star")}
            onClick={() =>
              void pressed.press("star", () =>
                model.patch(message.id, { starred: !message.starred }),
              )
            }
          >
            <Star size={18} fill={message.starred ? "currentColor" : "none"} />
          </button>
        </Show>
      </div>
    </div>
  );
}
