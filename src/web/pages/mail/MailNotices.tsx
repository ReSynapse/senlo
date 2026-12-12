import { useComputed, useSignalEffect, type Signal } from "@preact/signals";
import { useRef } from "preact/hooks";
import { Show } from "@preact/signals/utils";
import { FileText, X } from "lucide-preact";
import { FeedbackToast } from "../../components/FeedbackToast.tsx";
import { PendingSendRequests } from "../../components/PendingSendRequests.tsx";
import { SecurityNudge } from "../../components/SecurityNudge.tsx";
import { ReminderNotices } from "../../components/ReminderNotices.tsx";
import { Loading } from "../../components/Loading.tsx";
import type { AppLinkModel } from "../../../core/models/app-link.ts";
import type { ComposerModel, Composition } from "../../../core/models/composer.ts";
import type { MailModel } from "../../../core/models/mail.ts";
import type { SendIntentsModel } from "../../../core/models/send-intents.ts";
import { useServices } from "../../services.ts";
import { lazyPage } from "../../lib/lazy-page.ts";
import { withTemporal } from "../../lib/temporal.ts";

// Recovery rows show local event times, so this loads (with Temporal) only when
// there is something to recover.
const EventSaveRecovery = lazyPage(
  withTemporal(() =>
    import("../../components/EventSaveRecovery.tsx").then((m) => m.EventSaveRecovery),
  ),
);

const CONFIRMATION =
  /^(Draft saved|Category updated|Message captured|Message accepted|Message restored|Message marked|Moved |\d+ messages restored)/;
const TRASHED = /^Moved (“.+” |\d+ messages )?to Trash\.$/;

export function MailNotices({
  model,
  composer,
  appLink,
  sendIntents,
  eventOpen,
  replacement,
  openCalendar,
}: {
  model: MailModel;
  composer: ComposerModel;
  appLink: InstanceType<typeof AppLinkModel>;
  sendIntents: SendIntentsModel;
  eventOpen: Signal<boolean>;
  replacement: Signal<Composition | null>;
  openCalendar: () => void;
}) {
  const { eventCreations } = useServices();
  const { opened: compose, fromId } = composer;
  // A closed message with unsaved text says which message it is, so it never reads as the
  // draft an earlier "Draft saved." confirmed; that stale confirmation clears.
  const unsavedBanner = useComputed(() => composer.dirty.value && !compose.value);
  const unsavedLabel = useComputed(() => {
    const subject = composer.subject.value.trim(),
      to = composer.to.value.split(",")[0]?.trim();
    if (subject) return `“${subject}” isn’t saved yet.`;
    return to ? `Your message to ${to} isn’t saved yet.` : "Your new message isn’t saved yet.";
  });
  // New edits (here or in a freshly opened message) make an earlier "Draft saved." stale too,
  // so it never sits beside "Not saved yet".
  useSignalEffect(() => {
    if (
      (unsavedBanner.value || (compose.value && composer.dirty.value)) &&
      model.notice.peek().startsWith("Draft saved")
    )
      model.notice.value = "";
  });
  // Moving to another folder leaves the save confirmation behind with the editor it confirmed.
  const lastFolder = useRef(model.folder.peek());
  useSignalEffect(() => {
    const folder = model.folder.value;
    if (folder === lastFolder.current) return;
    lastFolder.current = folder;
    if (model.notice.peek().startsWith("Draft saved")) model.notice.value = "";
  });
  return (
    <>
      <SecurityNudge />
      <ReminderNotices openCalendar={openCalendar} />
      <Show
        when={() =>
          !eventOpen.value &&
          (eventCreations.records.value.length > 0 || eventCreations.error.value)
        }
      >
        <EventSaveRecovery model={eventCreations} compact />
      </Show>
      <Show when={appLink.busy}>
        <div class="mail-notice">
          <Loading label="Opening the link…" />
        </div>
      </Show>
      <Show when={appLink.error}>
        {(message) => (
          <div role="alert" class="mail-error">
            <span>{message}</span>
            <button aria-label="Dismiss link error" onClick={() => (appLink.error.value = null)}>
              <X size={15} />
            </button>
          </div>
        )}
      </Show>
      {/* A list that failed to load says so in place with Try again; no second banner. */}
      <Show
        when={() =>
          model.status.value === "error" && model.view.value === "mail" ? null : model.error.value
        }
      >
        {(error) => (
          <div role="alert" class="mail-error">
            {error}
            <button
              disabled={model.refreshing.value || model.busy.value}
              onClick={() => {
                model.error.value = null;
                void (model.status.peek() === "ready" ? model.refreshMail() : model.load());
              }}
            >
              Reload mailbox
            </button>
            <button aria-label="Dismiss error" onClick={() => (model.error.value = null)}>
              <X size={15} />
            </button>
          </div>
        )}
      </Show>
      <PendingSendRequests model={sendIntents} mail={model} />
      <Show when={unsavedBanner}>
        <div class="mail-notice draft-recovery" role="status">
          <FileText size={16} />
          <span>{unsavedLabel}</span>
          <button class="quiet-button" onClick={composer.resume}>
            Resume draft
          </button>
          <button
            class="quiet-button"
            onClick={() => (replacement.value = { mailboxId: fromId.peek() })}
          >
            Discard
          </button>
        </div>
      </Show>
      <Show when={() => (!compose.value ? composer.recoveryError.value : null)}>
        {(message) => (
          <p role="alert" class="mail-error">
            {message}
          </p>
        )}
      </Show>
      <FeedbackToast
        message={model.notice}
        empty=""
        autoDismiss={(text) => CONFIRMATION.test(text)}
        action={{
          label: "Undo",
          when: (text) => TRASHED.test(text) && model.trashed.value.length > 0,
          run: () => void model.undoTrash(),
        }}
      />
    </>
  );
}
