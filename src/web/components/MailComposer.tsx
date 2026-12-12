import { EMAIL_ATTACHMENT_LIMIT } from "../../core/contracts/attachments.ts";
import { useComputed, useSignal, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { useId, useRef } from "preact/hooks";
import { CalendarClock, Paperclip, Send, Trash2 } from "lucide-preact";
import type { ReadonlySignal } from "@preact/signals-core";
import { ComposerModel, compositionForMessage } from "../../core/models/composer.ts";
import type { MailModel } from "../../core/models/mail.ts";
import type { AttachmentsModel } from "../../core/models/attachments.ts";
import type { Mail } from "../../core/contracts/mail.ts";
import { audienceChange } from "../../core/mail-conversations.ts";
import { replyName } from "../../core/mail-stream.ts";
import { replySenderNotice } from "../../core/mail-recipients.ts";
import { SIGNATURE_SEPARATOR, signatureTail } from "../../core/contracts/mailbox-settings.ts";
import { errorMessage } from "../../core/api/client.ts";
import { MailAttachments } from "./MailAttachments.tsx";
import { InlinePanel } from "./InlinePanel.tsx";
import { LaterMenu } from "./LaterMenu.tsx";
import { scheduleChoices, UNDO_SEND_WINDOWS, undoSendWindow } from "../../core/mail-later.ts";
import { setUndoSendSeconds, undoSendSeconds } from "../lib/send-preferences.ts";
import { usePressed } from "../lib/pressed.ts";
import { useServices } from "../services.ts";
import { RecipientInput } from "./RecipientInput.tsx";
import { MessageEditor, type MessageEditorHandle } from "./MessageEditor.tsx";

export function MailComposer({
  model,
  composer,
  draftFiles,
  filesBlockSend,
  source,
  participants,
  inConversation = false,
  onMessage,
  onHeld,
}: {
  model: MailModel;
  composer: ComposerModel;
  draftFiles: AttachmentsModel;
  filesBlockSend: ReadonlySignal<boolean>;
  source: Mail | null;
  participants: readonly string[] | null;
  /** The reply's source belongs to the open conversation (an earlier message is open). */
  inConversation?: boolean;
  onMessage: (message: Mail) => void;
  /** A send is held: for the undo window (`undo`) or until a picked time. */
  onHeld?: (message: Mail, undo: boolean) => void;
}) {
  const { opened: compose, replyId, fromId, to, cc, bcc, subject, body } = composer;
  const { api } = useServices();
  const recipientInvalid = Boolean(composer.recipientError.value),
    recipientHelp = recipientInvalid ? "recipient-error" : undefined;
  const copyRecipientsOpen = useSignal(false);
  const dropping = useSignal(false);
  /** Files dropped on the editor go through the draft's own picker, one at a time; an unsaved
   * message is saved first, as Attach files does. */
  async function dropFiles(files: readonly File[]) {
    if (!files.length || draftFiles.busy.peek()) return;
    if (!visibleDraftId.peek()) {
      if (!(await composer.save(false, true))) return;
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    }
    for (const file of files) {
      const input = document.querySelector<HTMLInputElement>(
        ".composition-pane .attachment-picker input",
      );
      if (!input || input.disabled) return;
      const transfer = new DataTransfer();
      transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise<void>((done) => {
        const started = Date.now();
        const wait = () =>
          !draftFiles.busy.peek() || Date.now() - started > 60_000 ? done() : setTimeout(wait, 100);
        setTimeout(wait, 50);
      });
    }
  }
  const editingSignature = useSignal(false);
  const signatureSuffix = useComputed(() =>
    composer.signatureLogo.value ? signatureTail(body.value) : "",
  );
  const appliedSignature = useComputed(() => {
    const url = composer.signatureLogo.value;
    const suffix = signatureSuffix.value;
    return url && suffix ? { url, suffix, text: suffix.slice(SIGNATURE_SEPARATOR.length) } : null;
  });
  const previewSignature = useComputed(() =>
    editingSignature.value ? null : appliedSignature.value,
  );
  const messageText = useComputed(() => {
    const preview = previewSignature.value,
      text = body.value;
    return preview ? text.slice(0, -preview.suffix.length) : text;
  });
  const pressed = usePressed();
  // Keep the editor's presentation while the draft save and provider call settle.
  const sending = useSignal<{ draftId: string | undefined; dirty: boolean } | null>(null);
  const visibleDraftId = useComputed(() =>
    sending.value ? sending.value.draftId : composer.draftId.value,
  );
  // The draft open in the reader: its trash is this editor's, not the reader toolbar's.
  const openDraft = useComputed(
    () => Boolean(composer.draftId.value) && model.selectedId.value === composer.draftId.value,
  );
  const spinning = (name: string) => pressed.busy(name, composer.saving.value) || undefined;
  const reviewElement = useRef<HTMLHeadingElement>(null),
    creationElement = useRef<HTMLHeadingElement>(null),
    reviewButton = useRef<HTMLButtonElement>(null),
    messageElement = useRef<MessageEditorHandle>(null);
  const messageLabel = useId();
  const editorDisabled = useComputed(
    () => composer.saving.value || composer.deliveryBlocked.value || draftFiles.busy.value,
  );
  useSignalEffect(() => {
    const conflicted = composer.conflict.value,
      reviewed = composer.reviewedDraft.value;
    if (!conflicted) return;
    const frame = requestAnimationFrame(() => {
      if (reviewed) {
        reviewElement.current?.focus({ preventScroll: true });
        reviewElement.current?.scrollIntoView({ block: "start", behavior: "instant" });
      } else reviewButton.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  });
  function resolveReview(useSaved: boolean) {
    if (composer.resolveReview(useSaved))
      requestAnimationFrame(() => messageElement.current?.focus());
  }
  useSignalEffect(() => {
    const pending = composer.pendingCreation.value,
      saving = composer.saving.value;
    if (!pending || saving) return;
    const frame = requestAnimationFrame(() => {
      creationElement.current?.focus({ preventScroll: true });
      creationElement.current?.scrollIntoView({ block: "start", behavior: "instant" });
    });
    return () => cancelAnimationFrame(frame);
  });
  async function recoverCreation(action: () => Promise<boolean>) {
    if (await action())
      if (!composer.pendingCreation.peek() && !composer.conflict.peek())
        requestAnimationFrame(() => messageElement.current?.focus());
  }
  // Remounted per conversation, so the reply bar rests again on the next one.
  const engaged = useSignal(false);
  const envelopeOpen = useSignal(
    !replyId.peek() || Boolean(composer.draftId.peek() && (cc.peek() || bcc.peek())),
  );
  // The sender's signature goes under a message started here, and follows the
  // From address while untouched (ADR 0231). A reply bar at rest stays one line:
  // its signature arrives with the first focus.
  const applySenderSignature = () => {
    const box = model.mailboxes.peek().find((item) => item.id === fromId.peek());
    composer.applySignature(box?.signature, box?.signatureLogoUrl);
  };
  useSignalEffect(() => {
    void fromId.value;
    void model.mailboxes.value;
    if (!compose.value || (replyId.value && !engaged.value)) return;
    applySenderSignature();
  });
  let wasOpen = false;
  function replyChoices() {
    if (!source) return null;
    try {
      const boxes = model.mailboxes.value,
        all = compositionForMessage(source, boxes, "all"),
        one = compositionForMessage(source, boxes, "reply");
      if (all.to === one.to && all.cc === one.cc) return null;
      const mode = to.value === all.to && cc.value === all.cc ? "all" : "reply";
      const sent = source.folder === "sent" || source.originFolder === "sent";
      const only = sent
        ? (one.to || "").includes(",")
          ? "Only the To recipients"
          : `Only ${one.to}`
        : `Only ${source.senderName || source.from}`;
      return { mode, only };
    } catch {
      return null;
    }
  }
  useSignalEffect(() => {
    if (!compose.value) {
      editingSignature.value = false;
      copyRecipientsOpen.value = false;
      envelopeOpen.value = false;
    } else {
      if (!wasOpen && composer.draftId.peek() && (cc.peek() || bcc.peek()))
        envelopeOpen.value = true;
      if (!replyId.value) envelopeOpen.value = true;
      if (cc.value || bcc.value) copyRecipientsOpen.value = true;
    }
    wasOpen = compose.value;
  });
  function openSignatureText(removeLogo: boolean) {
    const footer = previewSignature.peek();
    if (!footer) return;
    const position = body.peek().length - footer.suffix.length;
    if (removeLogo) composer.removeSignatureLogo();
    else editingSignature.value = true;
    requestAnimationFrame(() => {
      messageElement.current?.focus();
      const caret = removeLogo ? position : position + SIGNATURE_SEPARATOR.length;
      messageElement.current?.setSelectionRange(caret, caret);
    });
  }
  function branchChange() {
    return audienceChange(participants, {
      from: model.mailboxes.value.find((box) => box.id === fromId.value)?.address || "",
      to: to.value,
      cc: cc.value,
    });
  }
  const senderNotice = () =>
    replySenderNotice(
      source,
      model.mailboxes.value.find((box) => box.id === fromId.value)?.address || "",
    );
  function chooseRecipients(all: boolean) {
    if (!source) return;
    try {
      const input = compositionForMessage(source, model.mailboxes.peek(), all ? "all" : "reply");
      to.value = input.to || "";
      cc.value = input.cc || "";
      bcc.value = "";
      replyId.value = source.id;
    } catch (caught) {
      composer.error.value = errorMessage(caught);
    }
  }
  /** An untouched reply rests as a one-line Stream reply bar until its text is focused. */
  function resting() {
    return Boolean(
      replyId.value &&
      !engaged.value &&
      !composer.draftId.value &&
      !body.value &&
      !envelopeOpen.value &&
      !composer.error.value &&
      !composer.recoveryError.value &&
      !composer.deliveryBlocked.value,
    );
  }
  async function send(at?: number) {
    if (
      sending.peek() ||
      !composer.canSave.peek() ||
      !composer.canSend.peek() ||
      filesBlockSend.peek()
    )
      return;
    // Undo send holds the message on the server for the window (ADR 0218).
    const undo = at === undefined && undoSendSeconds.peek() > 0;
    const hold = at ?? (undo ? Date.now() + undoSendSeconds.peek() * 1000 : undefined);
    sending.value = { draftId: composer.draftId.peek(), dirty: composer.dirty.peek() };
    try {
      const accepted = await composer.save(hold === undefined ? true : { at: hold });
      const message = model.messages.peek().find((row) => row.id === composer.draftId.peek());
      if (message && accepted && hold !== undefined) onHeld?.(message, undo);
      else if (message && (accepted || composer.deliveryBlocked.peek())) onMessage(message);
    } finally {
      sending.value = null;
    }
  }
  const choices = replyChoices();
  const replyTo =
    source && source.folder !== "sent" && source.originFolder !== "sent"
      ? replyName(source.senderName, source.from)
      : "";
  const placeholder = replyId.value
    ? replyTo
      ? `Reply to ${replyTo}…`
      : "Write your reply…"
    : "Write your message…";
  return (
    <Show when={compose}>
      <InlinePanel
        className={`composition-pane ${replyId.value ? "reply-composition" : ""} ${resting() ? "reply-resting" : ""} ${
          // An untouched reply for the previous conversation steps aside while the next one
          // opens, so the bar never offers "Reply to Nina…" under Julian's message. An earlier
          // message of the same conversation keeps the bar: it answers the latest message.
          resting() &&
          source &&
          model.selectedId.value &&
          model.selectedId.value !== source.id &&
          !inConversation
            ? "is-stale"
            : ""
        }`}
        title={visibleDraftId.value ? "Edit draft" : replyId.value ? "Reply" : "New message"}
        close={() => void composer.leave()}
      >
        <Show
          when={() => Boolean(source && model.selectedId.value !== source.id && !inConversation)}
        >
          <p class="composition-source">
            Replying to: {source?.subject || "(No subject)"} · {source?.senderName || source?.from}
          </p>
        </Show>
        {choices && (
          <div class="inline-reply-heading">
            <fieldset
              class="reply-audience"
              disabled={composer.saving.value || composer.deliveryBlocked.value}
            >
              <legend>Reply to</legend>
              <label>
                <input
                  type="radio"
                  name="reply-audience"
                  checked={choices.mode === "all"}
                  onChange={() => chooseRecipients(true)}
                />
                <span>Everyone</span>
              </label>
              <label>
                <input
                  type="radio"
                  name="reply-audience"
                  checked={choices.mode === "reply"}
                  onChange={() => chooseRecipients(false)}
                />
                <span>{choices.only}</span>
              </label>
            </fieldset>
          </div>
        )}
        <Show when={() => Boolean(replyId.value && senderNotice())}>
          <p class="branch-notice" role="status">
            {senderNotice()}
          </p>
        </Show>
        {/* The direct-branch notice is for writing: the resting reply bar stays one line
            (AF-106). Which address the reply comes from shows at rest too (PRIV-11). */}
        <Show when={() => Boolean(source) && !resting() && branchChange() !== "same"}>
          <p class="branch-notice" role="status">
            {branchChange() === "direct"
              ? "Starts or continues a direct conversation. The group conversation stays separate."
              : branchChange() === "group"
                ? "Changed recipients create a separate conversation linked to this one."
                : "Review the recipients before sending."}
          </p>
        </Show>
        <form
          id="message-composition"
          aria-label="Message composition"
          // Send stays disabled until the message can go and send() checks again, so the
          // browser's own "Please fill in this field" tip (for the folded subject) only adds noise.
          noValidate
          class={dropping.value ? "is-dropping" : undefined}
          onDragOver={(e) => {
            if (!e.dataTransfer?.types.includes("Files") || resting()) return;
            e.preventDefault();
            dropping.value = true;
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) dropping.value = false;
          }}
          onDrop={(e) => {
            if (!e.dataTransfer?.files.length || resting()) return;
            e.preventDefault();
            dropping.value = false;
            void dropFiles([...e.dataTransfer.files]);
          }}
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <fieldset
            disabled={
              composer.saving.value || composer.deliveryBlocked.value || draftFiles.busy.value
            }
          >
            <details
              class="composition-envelope"
              open={envelopeOpen.value}
              onToggle={(event) => (envelopeOpen.value = event.currentTarget.open)}
            >
              {/* New messages and drafts show the envelope; replies summarise it here. */}
              <summary>
                <span class="envelope-title">Recipients and subject</span>
                <span class="reply-recipient-summary">
                  To: {to.value || "Choose recipients"}
                  {cc.value ? ` · CC: ${cc.value}` : ""}
                  {bcc.value ? " · BCC added" : ""}
                </span>
              </summary>
              {/* One address needs no choice; it is still the sender. */}
              <Show when={() => model.mailboxes.value.length > 1}>
                <label>
                  From
                  <select
                    value={fromId.value}
                    onChange={(e) => (fromId.value = e.currentTarget.value)}
                  >
                    <For each={model.mailboxes}>
                      {(box) => <option value={box.id}>{box.address}</option>}
                    </For>
                  </select>
                </label>
              </Show>
              <div class="envelope-row">
                <label>
                  To
                  <RecipientInput
                    label="To"
                    api={api}
                    context={draftFiles.context}
                    value={to}
                    invalid={recipientInvalid}
                    describedBy={recipientHelp}
                    placeholder="Add a recipient"
                  />
                </label>
                <button
                  type="button"
                  class="copy-toggle"
                  aria-expanded={copyRecipientsOpen.value}
                  aria-controls="copy-recipients"
                  onClick={() => (copyRecipientsOpen.value = !copyRecipientsOpen.value)}
                >
                  CC and BCC
                </button>
              </div>
              <div
                id="copy-recipients"
                class="recipient-options"
                hidden={!copyRecipientsOpen.value}
              >
                <label>
                  CC
                  <RecipientInput
                    label="CC"
                    api={api}
                    context={draftFiles.context}
                    value={cc}
                    invalid={recipientInvalid}
                    describedBy={recipientHelp}
                  />
                </label>
                <label>
                  BCC
                  <RecipientInput
                    label="BCC"
                    api={api}
                    context={draftFiles.context}
                    value={bcc}
                    invalid={recipientInvalid}
                    describedBy={recipientHelp}
                  />
                </label>
                <p class="form-help">
                  Separate addresses with commas. BCC stays hidden from others.
                </p>
              </div>
              <Show when={composer.recipientError}>
                {(message) => (
                  <p id="recipient-error" class="form-error" role="status">
                    {message}
                  </p>
                )}
              </Show>
              <label>
                Subject
                <input
                  class="composition-subject"
                  required
                  maxLength={998}
                  value={subject.value}
                  onInput={(e) => (subject.value = e.currentTarget.value)}
                />
              </label>
            </details>
            <div class="body-label">
              <span id={messageLabel} class="body-label-text">
                Message
              </span>
              <MessageEditor
                handle={messageElement}
                labelledBy={messageLabel}
                value={messageText}
                tools={engaged}
                disabled={editorDisabled}
                maxLength={100_000 - (previewSignature.value?.suffix.length ?? 0)}
                placeholder={placeholder}
                onFocus={() => {
                  engaged.value = true;
                  // A reply takes its signature now; show it before the first key
                  // lands, so typing starts above the signature, not in its place.
                  applySenderSignature();
                  const top = () => {
                    const field = messageElement.current;
                    if (!editingSignature.peek() && composer.blank.peek() && field?.value)
                      field.setSelectionRange(0, 0);
                  };
                  top();
                  // A click places its caret after this handler.
                  requestAnimationFrame(top);
                }}
                onInput={(text) => (body.value = text + (previewSignature.peek()?.suffix ?? ""))}
                onSubmit={() => void send()}
              />
            </div>
            <Show when={previewSignature}>
              {(footer) => (
                <div class="composer-signature" role="group" aria-label="Signature">
                  <div class="composer-signature-content">
                    <iframe
                      key={footer.url}
                      class="signature-logo-preview"
                      title="Signature logo preview"
                      sandbox="allow-scripts"
                      referrerPolicy="no-referrer"
                      src={`/signature-logo-preview.html#${encodeURIComponent(footer.url)}`}
                      width={64}
                      height={64}
                    />
                    <p class="composer-signature-text">{footer.text}</p>
                  </div>
                  <div class="composer-signature-actions">
                    <button
                      type="button"
                      class="quiet-button"
                      onClick={() => openSignatureText(false)}
                    >
                      Edit signature
                    </button>
                    <button
                      type="button"
                      class="quiet-button"
                      onClick={() => openSignatureText(true)}
                    >
                      Remove logo
                    </button>
                  </div>
                </div>
              )}
            </Show>
            <Show when={() => editingSignature.value && appliedSignature.value}>
              <button
                type="button"
                class="quiet-button"
                onClick={() => {
                  editingSignature.value = false;
                  messageElement.current?.focus();
                }}
              >
                Preview signature
              </button>
            </Show>
          </fieldset>
          <Show when={visibleDraftId}>
            <MailAttachments
              model={draftFiles}
              editable
              disabled={composer.saving.value || composer.deliveryBlocked.value}
            />
          </Show>
          <Show when={composer.error}>
            {(error) => (
              <p role="alert" class="form-error">
                {error}
              </p>
            )}
          </Show>
          <Show when={composer.notice}>
            {(message) => (
              <p role="status" class="composer-status">
                {message}
              </p>
            )}
          </Show>
          <Show when={() => !composer.saving.value && composer.pendingCreation.value}>
            <section class="draft-conflict-review" aria-label="Draft save recovery">
              <h3 ref={creationElement} tabIndex={-1}>
                Earlier draft save
              </h3>
              <p class="form-help">
                Your edits are kept here. Check whether the earlier save reached Drafts before
                saving again. Checking creates and sends nothing.
              </p>
              <div class="dialog-actions">
                <button
                  type="button"
                  class="quiet-button"
                  disabled={composer.saving.value || !composer.mailboxReady.value}
                  aria-busy={spinning("check")}
                  onClick={() =>
                    void pressed.press("check", () => recoverCreation(composer.checkCreation))
                  }
                >
                  Check saved draft
                </button>
                <Show when={() => composer.creationState.value === "missing"}>
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={composer.saving.value || !composer.mailboxReady.value}
                    aria-busy={spinning("retry")}
                    onClick={() =>
                      void pressed.press("retry", () => recoverCreation(composer.retryCreation))
                    }
                  >
                    Finish earlier save
                  </button>
                </Show>
                <Show when={() => composer.creationState.value !== "removed"}>
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={composer.saving.value || !composer.mailboxReady.value}
                    onClick={() => void recoverCreation(composer.cancelCreation)}
                  >
                    Cancel earlier save
                  </button>
                </Show>
                <Show when={() => composer.creationState.value === "removed"}>
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={composer.saving.value}
                    onClick={() => {
                      if (composer.startNewAfterRemoval())
                        requestAnimationFrame(() => messageElement.current?.focus());
                    }}
                  >
                    Start a new draft
                  </button>
                </Show>
              </div>
              <Show when={() => composer.creationState.value === "missing"}>
                <p class="form-help">
                  No saved result was found. Finish earlier save repeats only its original message.
                  Cancel it to save your current edits as a new request.
                </p>
              </Show>
            </section>
          </Show>
          <Show when={() => composer.conflict.value && !composer.reviewedDraft.value}>
            <button
              ref={reviewButton}
              class="quiet-button"
              type="button"
              disabled={composer.saving.value || draftFiles.busy.value}
              aria-busy={spinning("review")}
              onClick={() =>
                void pressed.press("review", async () => {
                  if (await composer.reviewLatest()) await draftFiles.reload();
                })
              }
            >
              Review saved version
            </button>
          </Show>
          <Show when={composer.reviewedDraft}>
            {(saved) => (
              <section class="draft-conflict-review" aria-label="Saved version">
                <h3 ref={reviewElement} tabIndex={-1}>
                  Saved version
                </h3>
                <p class="form-help">
                  Compare this with your edits above. Continuing with your edits replaces this
                  version on your next save. Files stay attached to this draft.
                </p>
                <dl>
                  <dt>From</dt>
                  <dd>{saved.from}</dd>
                  <dt>To</dt>
                  <dd>{saved.to || "None"}</dd>
                  <dt>CC</dt>
                  <dd>{saved.cc || "None"}</dd>
                  <dt>BCC</dt>
                  <dd>{saved.bcc || "None"}</dd>
                  <dt>Subject</dt>
                  <dd>{saved.subject || "(No subject)"}</dd>
                </dl>
                <p class="draft-conflict-text">{saved.text || "(Empty message)"}</p>
                <div class="dialog-actions">
                  <button
                    class="quiet-button"
                    type="button"
                    disabled={composer.saving.value || draftFiles.busy.value}
                    onClick={() => resolveReview(false)}
                  >
                    Continue with my edits
                  </button>
                  <button
                    class="quiet-button"
                    type="button"
                    disabled={composer.saving.value || draftFiles.busy.value}
                    onClick={() => resolveReview(true)}
                  >
                    Use saved version
                  </button>
                </div>
              </section>
            )}
          </Show>
          <Show when={() => !composer.saving.value && !composer.mailboxReady.value}>
            <p class="composer-status" role="status">
              Your draft is kept here. Saving will be available when the mailbox is ready.
            </p>
          </Show>
          <Show when={() => !sending.value && composer.sendBlockedReason.value}>
            {(reason) => (
              <p class="composer-status" role="status">
                {reason}
              </p>
            )}
          </Show>
          <Show
            when={() =>
              !sending.value && !composer.sendBlockedReason.value && !composer.deliveryBlocked.value
                ? composer.sendHint.value ||
                  (filesBlockSend.value ? "Send is available once files finish loading." : null)
                : null
            }
          >
            {(hint) => (
              // The To field's placeholder already asks for a recipient, and a reply's empty
              // text and disabled Send already say what is missing; screen readers still hear it.
              <p
                class={`composer-status ${
                  hint === "Add a recipient to send." ||
                  (replyId.value && hint === "Write a message to send.")
                    ? "sr-only"
                    : ""
                }`}
                role="status"
              >
                {hint}
              </p>
            )}
          </Show>
          <Show when={composer.recoveryError}>
            {(message) => (
              <p role="alert" class="form-error">
                {message}
              </p>
            )}
          </Show>
        </form>
        <div class="dialog-actions composition-actions">
          <button
            class="primary-button composer-send"
            disabled={
              Boolean(sending.value) ||
              !composer.canSave.value ||
              !composer.canSend.value ||
              filesBlockSend.value
            }
            type="submit"
            form="message-composition"
            aria-busy={Boolean(sending.value) || undefined}
          >
            <Send size={16} />
            {/* Phones show "Send" so the foot stays one row; the full name stays for assistive tech. */}
            <span>
              Send
              <span class="send-label-rest">
                {model.deliveryMode.value === "local" ? " to local outbox" : " message"}
              </span>
            </span>
          </button>
          <LaterMenu
            id="schedule-send-menu"
            label="Schedule send"
            pickLabel="Send at"
            choices={() => scheduleChoices()}
            buttonClass="icon-button has-tip schedule-send"
            icon={<CalendarClock size={16} />}
            disabled={!composer.canSave.value || !composer.canSend.value || filesBlockSend.value}
            onPick={(at) => void send(at)}
            footer={
              <label class="later-setting">
                <span>Undo send</span>
                <select
                  value={String(undoSendSeconds.value)}
                  onChange={(event) =>
                    setUndoSendSeconds(undoSendWindow(event.currentTarget.value))
                  }
                >
                  {UNDO_SEND_WINDOWS.map((seconds) => (
                    <option key={seconds} value={String(seconds)}>
                      {seconds ? `${seconds} seconds` : "Off"}
                    </option>
                  ))}
                </select>
              </label>
            }
          />
          <button
            type="button"
            class="quiet-button"
            disabled={
              !composer.canSave.value ||
              draftFiles.busy.value ||
              // An untouched new message has nothing to keep yet; a forward already has text.
              (!composer.draftId.value &&
                !composer.dirty.value &&
                !composer.subject.value.trim() &&
                !composer.body.value.trim())
            }
            aria-busy={spinning("save")}
            onClick={() => void pressed.press("save", () => composer.save())}
          >
            Save draft
          </button>
          {/* One Attach files in the foot for every editor: before the first save it saves,
              then it opens the saved draft's file picker. */}
          <button
            class="quiet-button attach-button"
            type="button"
            title={
              visibleDraftId.value ? EMAIL_ATTACHMENT_LIMIT : "Saves the draft, then adds files"
            }
            disabled={
              visibleDraftId.value
                ? composer.saving.value ||
                  draftFiles.busy.value ||
                  draftFiles.status.value !== "ready"
                : !composer.canSave.value
            }
            aria-busy={spinning("attach") || draftFiles.busy.value || undefined}
            onClick={() =>
              visibleDraftId.peek()
                ? document
                    .querySelector<HTMLInputElement>(".composition-pane .attachment-picker input")
                    ?.click()
                : void pressed.press("attach", () => composer.save(false, true))
            }
          >
            <Paperclip size={16} />
            <span class="attach-label">Attach files</span>
          </button>
          <p class="composer-status save-state" role="status">
            {composer.deliveryBlocked.value
              ? "Draft locked. Check its delivery before trying again."
              : (sending.value?.dirty ?? composer.dirty.value) && !composer.recoveryError.value
                ? "Not saved yet"
                : visibleDraftId.value
                  ? "Saved"
                  : ""}
          </p>
          {/* Discarding a saved draft moves it to Trash, where the toast offers Undo. */}
          <button
            type="button"
            class="icon-button has-tip composer-discard"
            // A saved draft goes to Trash like any message; the reader's own trash steps aside.
            aria-label={openDraft.value ? "Move message to trash" : "Discard draft"}
            data-tip={openDraft.value ? "Move to trash" : "Discard"}
            disabled={
              Boolean(sending.value) ||
              composer.saving.value ||
              (!composer.draftId.value && !composer.dirty.value)
            }
            aria-busy={spinning("discard")}
            onClick={() =>
              void pressed.press("discard", async () => {
                const saved = composer.draftId.peek();
                // The draft open in the reader goes to Trash as the reader's trash did; the
                // reader then closes it. Any other editor is discarded first.
                if (saved && openDraft.peek())
                  return void (await model.patch(saved, { folder: "trash" }));
                if (!composer.discard()) return;
                if (saved) await model.patch(saved, { folder: "trash" });
              })
            }
          >
            <Trash2 size={16} />
          </button>
        </div>
      </InlinePanel>
    </Show>
  );
}
