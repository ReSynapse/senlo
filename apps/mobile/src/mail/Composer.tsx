import { useRef } from "react";
import { useComputed, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Pressable, Text, TextInput, View } from "react-native";
import { CalendarClock, ChevronDown, ChevronRight, Paperclip, Send } from "lucide-react-native";
import { compositionForMessage } from "../../../../src/core/models/composer.ts";
import type { MobileMailboxModel } from "../../../../src/core/models/mobile-mailbox.ts";
import { audienceChange } from "../../../../src/core/mail-conversations.ts";
import { replySenderNotice } from "../../../../src/core/mail-recipients.ts";
import { errorMessage } from "../../../../src/core/api/client.ts";
import { session } from "../services";
import { Sheet } from "../components";
import { ConfirmDialog, IconButton, Pill } from "../calm";
import { usePressed } from "../pressed";
import { useTheme } from "../styles";
import { MailFiles } from "../MailFiles";
import { EnvelopeRow } from "./composer/EnvelopeRow";
import { LaterPanel } from "./composer/LaterPanel";
import { announceHeld } from "./composer/HeldSend";
import { undoSendSeconds } from "./composer/send-preferences";

/**
 * The native writing sheet, matching the web MailComposer: reply audience,
 * From when there are several addresses, folded CC/BCC, the address's
 * signature, schedule and undo send, files and the draft recovery states.
 */
export function ComposerSheet({ model }: { model: MobileMailboxModel }) {
  useSignals();
  const { colors, ui } = useTheme(),
    { composer, mail, conversations } = model;
  const { replyId, fromId, to, cc, bcc, subject, body } = composer;
  const discardRequested = useSignal(false),
    laterOpen = useSignal(false),
    // A reply takes its signature with the first focus on its text, as on the web.
    engaged = useSignal(false),
    bodyFocused = useSignal(false);
  const envelopeOpen = useSignal(
    !replyId.peek() || Boolean(composer.draftId.peek() && (cc.peek() || bcc.peek())),
  );
  const copyOpen = useSignal(Boolean(cc.peek() || bcc.peek()));
  const messageField = useRef<TextInput>(null);
  const pressed = usePressed();
  const source = useComputed(
    () =>
      conversations.messages.value.find((row) => row.id === replyId.value) ||
      mail.messages.value.find((row) => row.id === replyId.value) ||
      null,
  );
  const participants = useComputed(() => {
    const message = source.value,
      described = conversations.descriptions.value,
      rows = conversations.messages.value,
      selected = conversations.selected.value;
    if (!message) return null;
    return (
      described.get(message.id)?.participants ||
      (rows.some((row) => row.id === message.id) ? selected?.participants || null : null)
    );
  });
  const fromAddress = useComputed(
    () => mail.mailboxes.value.find((box) => box.id === fromId.value)?.address || "",
  );
  const applySenderSignature = () => {
    const box = mail.mailboxes.peek().find((item) => item.id === fromId.peek());
    composer.applySignature(box?.signature, box?.signatureLogoUrl);
  };
  // The sender's signature goes under a message started here and follows the
  // From address while untouched (ADR 0231).
  useSignalEffect(() => {
    void fromId.value;
    void mail.mailboxes.value;
    if (!composer.opened.value || (replyId.value && !engaged.value)) return;
    applySenderSignature();
  });
  useSignalEffect(() => {
    if (cc.value || bcc.value) copyOpen.value = true;
    if (!replyId.value) envelopeOpen.value = true;
  });

  const replyChoices = (() => {
    const message = source.value;
    if (!message) return null;
    try {
      const boxes = mail.mailboxes.value,
        all = compositionForMessage(message, boxes, "all"),
        one = compositionForMessage(message, boxes, "reply");
      if (all.to === one.to && all.cc === one.cc) return null;
      const mode = to.value === all.to && cc.value === all.cc ? "all" : "reply";
      const sent = message.folder === "sent" || message.originFolder === "sent";
      const only = sent
        ? (one.to || "").includes(",")
          ? "Only the To recipients"
          : `Only ${one.to}`
        : `Only ${message.senderName || message.from}`;
      return { mode, only };
    } catch {
      return null;
    }
  })();
  function chooseRecipients(all: boolean) {
    const message = source.peek();
    if (!message) return;
    try {
      const input = compositionForMessage(message, mail.mailboxes.peek(), all ? "all" : "reply");
      to.value = input.to || "";
      cc.value = input.cc || "";
      bcc.value = "";
      replyId.value = message.id;
    } catch (caught) {
      composer.error.value = errorMessage(caught);
    }
  }
  const senderNotice = replyId.value ? replySenderNotice(source.value, fromAddress.value) : null;
  const branch = source.value
    ? audienceChange(participants.value, { from: fromAddress.value, to: to.value, cc: cc.value })
    : "same";

  async function send(at?: number) {
    // Undo send holds the message on the server for the window (ADR 0218).
    const undo = at === undefined && undoSendSeconds.peek() > 0;
    const hold = at ?? (undo ? Date.now() + undoSendSeconds.peek() * 1000 : undefined);
    const accepted = await model.saveComposition(hold === undefined ? true : { at: hold });
    const message = mail.messages.peek().find((row) => row.id === composer.draftId.peek());
    if (message && accepted && hold !== undefined) announceHeld(message, undo);
  }

  const locked =
    composer.saving.value ||
    composer.deliveryBlocked.value ||
    model.draftFiles.busy.value ||
    model.draftFileActions.busy.value;
  const verified = Boolean(session.user.value?.emailVerified);
  const sendDisabled =
    !composer.canSave.value || !composer.canSend.value || model.filesBlockSend.value || !verified;
  const message = source.value;
  const replyName =
    message && message.folder !== "sent" && message.originFolder !== "sent"
      ? (message.senderName || "").trim().split(/\s+/)[0]
      : "";
  const placeholder = replyId.value
    ? replyName
      ? `Reply to ${replyName}…`
      : "Write your reply…"
    : "Write your message…";
  const saveState = composer.deliveryBlocked.value
    ? "Draft locked. Check its delivery before trying again."
    : composer.dirty.value && !composer.recoveryError.value
      ? "Not saved yet"
      : composer.draftId.value
        ? "Saved"
        : "";
  // A panel inside the sheet: a hairline above it, no second card edge.
  const section = { gap: 10, paddingTop: 14, borderTopWidth: 1, borderColor: colors.line } as const;
  const hint =
    !composer.sendBlockedReason.value && !composer.deliveryBlocked.value
      ? composer.sendHint.value ||
        (model.filesBlockSend.value ? "Send is available once files finish loading." : null)
      : null;

  return (
    <Sheet
      title={composer.draftId.value ? "Edit draft" : replyId.value ? "Reply" : "New message"}
      close={() => composer.close()}
      closeDisabled={composer.saving.value || model.draftFileActions.busy.value}
      error={composer.error.value || composer.recoveryError.value}
      footer={
        <View style={{ gap: 12 }}>
          {laterOpen.value ? (
            <LaterPanel
              disabled={sendDisabled}
              close={() => (laterOpen.value = false)}
              onPick={(at) => void pressed.press("send", () => send(at))}
            />
          ) : null}
          <View style={[ui.row, { flexWrap: "wrap" }]}>
            <Pill
              label={mail.deliveryMode.value === "local" ? "Send to local outbox" : "Send"}
              icon={Send}
              tone="accent"
              disabled={sendDisabled}
              busy={pressed.busy("send", composer.saving.value)}
              onPress={() => void pressed.press("send", () => send())}
            />
            <IconButton
              icon={CalendarClock}
              label="Schedule send"
              active={laterOpen.value}
              disabled={sendDisabled && !laterOpen.value}
              onPress={() => (laterOpen.value = !laterOpen.peek())}
            />
            <Pill
              label="Save draft"
              busy={pressed.busy("save", composer.saving.value)}
              disabled={
                !composer.canSave.value ||
                model.draftFileActions.busy.value ||
                // An untouched new message has nothing to keep yet.
                (!composer.draftId.value && !composer.dirty.value)
              }
              onPress={() => void pressed.press("save", () => model.saveComposition())}
            />
            {!composer.draftId.value ? (
              <Pill
                label="Attach files"
                icon={Paperclip}
                accessibilityLabel="Attach files. Saves the draft first."
                disabled={!composer.canSave.value}
                busy={pressed.busy(
                  "attach",
                  composer.saving.value || model.draftFileActions.busy.value,
                )}
                onPress={() =>
                  void pressed.press("attach", () => model.saveComposition(false, true))
                }
              />
            ) : null}
            {saveState ? (
              <Text accessibilityRole="text" accessibilityLiveRegion="polite" style={ui.muted}>
                {saveState}
              </Text>
            ) : null}
          </View>
        </View>
      }
    >
      {message && mail.selectedId.value !== message.id ? (
        <Text style={ui.muted} numberOfLines={1}>
          Replying to: {message.subject || "(No subject)"} · {message.senderName || message.from}
        </Text>
      ) : null}
      {replyChoices ? (
        <View accessibilityRole="radiogroup" accessibilityLabel="Reply to" style={ui.wrap}>
          <Pill
            label="Everyone"
            selected={replyChoices.mode === "all"}
            disabled={locked}
            onPress={() => chooseRecipients(true)}
          />
          <Pill
            label={replyChoices.only}
            selected={replyChoices.mode === "reply"}
            disabled={locked}
            onPress={() => chooseRecipients(false)}
          />
        </View>
      ) : null}
      {senderNotice ? (
        <Text accessibilityRole="text" accessibilityLiveRegion="polite" style={ui.muted}>
          {senderNotice}
        </Text>
      ) : null}
      {message && branch !== "same" ? (
        <Text accessibilityRole="text" accessibilityLiveRegion="polite" style={ui.muted}>
          {branch === "direct"
            ? "Starts or continues a direct conversation. The group conversation stays separate."
            : branch === "group"
              ? "Changed recipients create a separate conversation linked to this one."
              : "Review the recipients before sending."}
        </Text>
      ) : null}
      {!verified ? (
        <Text accessibilityRole="alert" style={ui.alert}>
          Verify your recovery email before sending. Saving a draft is available now.
        </Text>
      ) : null}

      <View>
        {replyId.value ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Recipients and subject"
            accessibilityState={{ expanded: envelopeOpen.value }}
            onPress={() => (envelopeOpen.value = !envelopeOpen.peek())}
            style={[ui.row, { minHeight: 44, borderBottomWidth: 1, borderColor: colors.line }]}
          >
            {envelopeOpen.value ? (
              <ChevronDown size={16} color={colors.muted} strokeWidth={1.8} />
            ) : (
              <ChevronRight size={16} color={colors.muted} strokeWidth={1.8} />
            )}
            <Text style={[ui.muted, ui.grow]} numberOfLines={envelopeOpen.value ? 1 : 2}>
              {envelopeOpen.value
                ? "Recipients and subject"
                : `To: ${to.value || "Choose recipients"}${cc.value ? ` · CC: ${cc.value}` : ""}${bcc.value ? " · BCC added" : ""}`}
            </Text>
          </Pressable>
        ) : null}
        {envelopeOpen.value ? (
          <>
            {/* One address needs no choice; it is still the sender. */}
            {mail.mailboxes.value.length > 1 ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  paddingVertical: 8,
                  borderBottomWidth: 1,
                  borderColor: colors.line,
                }}
              >
                <Text style={{ width: 62, color: colors.muted, fontSize: 15 }}>From</Text>
                <View
                  accessibilityRole="radiogroup"
                  accessibilityLabel="From"
                  style={[ui.wrap, ui.grow]}
                >
                  {mail.mailboxes.value.map((box) => (
                    <Pill
                      key={box.id}
                      label={box.address}
                      selected={box.id === fromId.value}
                      disabled={locked}
                      onPress={() => (fromId.value = box.id)}
                    />
                  ))}
                </View>
              </View>
            ) : null}
            <EnvelopeRow
              label="To"
              value={to.value}
              onChangeText={(text) => (to.value = text)}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              editable={!locked}
              maxLength={16384}
              invalid={Boolean(composer.recipientError.value)}
              right={
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="CC and BCC"
                  accessibilityState={{ expanded: copyOpen.value }}
                  onPress={() => (copyOpen.value = !copyOpen.peek())}
                  hitSlop={4}
                  style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 4 }}
                >
                  <Text style={{ color: colors.accent, fontSize: 14, fontWeight: "500" }}>
                    CC and BCC
                  </Text>
                </Pressable>
              }
            />
            {copyOpen.value ? (
              <>
                <EnvelopeRow
                  label="CC"
                  value={cc.value}
                  onChangeText={(text) => (cc.value = text)}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!locked}
                  maxLength={16384}
                  invalid={Boolean(composer.recipientError.value)}
                />
                <EnvelopeRow
                  label="BCC"
                  value={bcc.value}
                  onChangeText={(text) => (bcc.value = text)}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!locked}
                  maxLength={16384}
                  invalid={Boolean(composer.recipientError.value)}
                />
                <Text style={[ui.muted, { paddingTop: 6 }]}>
                  Separate addresses with commas. BCC stays hidden from others.
                </Text>
              </>
            ) : null}
            {composer.recipientError.value ? (
              <Text accessibilityRole="text" style={[ui.fieldError, { fontSize: 14 }]}>
                {composer.recipientError.value}
              </Text>
            ) : null}
            <EnvelopeRow
              label="Subject"
              value={subject.value}
              onChangeText={(text) => (subject.value = text)}
              editable={!locked}
              maxLength={998}
              style={{ fontSize: 18, fontWeight: "500" }}
            />
          </>
        ) : null}
      </View>
      <TextInput
        ref={messageField}
        accessibilityLabel="Message"
        value={body.value}
        onChangeText={(text) => (body.value = text)}
        onFocus={() => {
          bodyFocused.value = true;
          engaged.value = true;
          // A reply takes its signature now; typing starts above it.
          applySenderSignature();
          if (composer.blank.peek() && body.peek())
            setTimeout(() => messageField.current?.setSelection(0, 0), 50);
        }}
        onBlur={() => (bodyFocused.value = false)}
        placeholder={placeholder}
        placeholderTextColor={colors.muted}
        multiline
        editable={!locked}
        maxLength={100000}
        style={[
          ui.body,
          {
            minHeight: 200,
            textAlignVertical: "top",
            paddingVertical: 4,
            paddingLeft: 10,
            borderLeftWidth: 2,
            borderColor: bodyFocused.value ? colors.draftEdge : "transparent",
          },
        ]}
      />
      {composer.signatureLogo.value ? (
        <View style={{ alignItems: "flex-start" }}>
          <Text style={ui.muted}>Signature logo included</Text>
          <Pill label="Remove logo" onPress={composer.removeSignatureLogo} disabled={locked} />
        </View>
      ) : null}
      {composer.draftId.value ? (
        <MailFiles
          files={model.draftFiles}
          actions={model.draftFileActions}
          editable
          disabled={!composer.canSave.value}
        />
      ) : null}
      {composer.notice.value ? (
        <Text accessibilityRole="text" accessibilityLiveRegion="polite" style={ui.muted}>
          {composer.notice.value}
        </Text>
      ) : null}
      {composer.pendingCreation.value ? (
        <View style={section}>
          <Text style={ui.heading} accessibilityRole="header">
            Earlier draft save
          </Text>
          <Text style={ui.muted}>
            Your edits are kept here. Check whether the earlier save reached Drafts before saving
            again.
          </Text>
          <View style={ui.wrap}>
            <Pill
              label="Check saved draft"
              disabled={composer.saving.value || !composer.mailboxReady.value}
              busy={pressed.busy("check", composer.saving.value)}
              onPress={() => void pressed.press("check", () => composer.checkCreation())}
            />
            {composer.creationState.value === "missing" ? (
              <Pill
                label="Finish earlier save"
                disabled={composer.saving.value || !composer.mailboxReady.value}
                busy={pressed.busy("finish", composer.saving.value)}
                onPress={() => void pressed.press("finish", () => composer.retryCreation())}
              />
            ) : null}
            {composer.creationState.value === "removed" ? (
              <Pill
                label="Start a new draft"
                disabled={composer.saving.value}
                onPress={() => {
                  composer.startNewAfterRemoval();
                }}
              />
            ) : (
              <Pill
                label="Cancel earlier save"
                disabled={composer.saving.value || !composer.mailboxReady.value}
                busy={pressed.busy("cancel", composer.saving.value)}
                onPress={() => void pressed.press("cancel", () => composer.cancelCreation())}
              />
            )}
          </View>
          {composer.creationState.value === "missing" ? (
            <Text style={ui.muted}>
              No saved copy was found. Finish the earlier save, or cancel it to save your edits as a
              new draft.
            </Text>
          ) : null}
        </View>
      ) : null}
      {composer.conflict.value && !composer.reviewedDraft.value ? (
        <Pill
          label="Review saved version"
          disabled={composer.saving.value || model.draftFileActions.busy.value}
          busy={pressed.busy("review", composer.saving.value)}
          onPress={() =>
            void pressed.press("review", async () => {
              if (await composer.reviewLatest()) await model.draftFiles.reload();
            })
          }
        />
      ) : null}
      {composer.reviewedDraft.value ? (
        <View style={section}>
          <Text style={ui.heading} accessibilityRole="header">
            Saved version
          </Text>
          <Text style={ui.muted}>
            Compare this with your edits above. Continuing with your edits replaces this version on
            your next save. Files stay attached to this draft.
          </Text>
          <Text style={ui.body} selectable>
            From: {composer.reviewedDraft.value.from}
            {"\n"}
            To: {composer.reviewedDraft.value.to || "None"}
            {"\n"}
            CC: {composer.reviewedDraft.value.cc || "None"}
            {"\n"}
            BCC: {composer.reviewedDraft.value.bcc || "None"}
            {"\n"}
            Subject: {composer.reviewedDraft.value.subject || "(No subject)"}
            {"\n\n"}
            {composer.reviewedDraft.value.text || "(Empty message)"}
          </Text>
          <View style={ui.wrap}>
            <Pill
              label="Continue with my edits"
              disabled={composer.saving.value || model.draftFileActions.busy.value}
              onPress={() => {
                composer.resolveReview(false);
              }}
            />
            <Pill
              label="Use saved version"
              disabled={composer.saving.value || model.draftFileActions.busy.value}
              onPress={() => {
                composer.resolveReview(true);
              }}
            />
          </View>
        </View>
      ) : null}
      {!composer.mailboxReady.value ? (
        <Text accessibilityRole="text" accessibilityLiveRegion="polite" style={ui.muted}>
          Your draft is kept here. Saving will be available when the mailbox is ready.
        </Text>
      ) : null}
      {composer.sendBlockedReason.value ? (
        <Text accessibilityRole="text" accessibilityLiveRegion="polite" style={ui.muted}>
          {composer.sendBlockedReason.value}
        </Text>
      ) : null}
      {hint ? (
        <Text accessibilityRole="text" accessibilityLiveRegion="polite" style={ui.muted}>
          {hint}
        </Text>
      ) : null}
      {discardRequested.value ? (
        <ConfirmDialog
          title="Discard unsaved changes?"
          body="A draft you saved earlier is kept."
          confirmLabel="Discard"
          cancelLabel="Keep writing"
          danger
          busy={composer.saving.value}
          onConfirm={() => composer.discard()}
          onCancel={() => (discardRequested.value = false)}
        />
      ) : null}
      {composer.dirty.value && !discardRequested.value ? (
        <Pill
          label="Discard unsaved changes"
          tone="danger"
          disabled={composer.saving.value || model.draftFileActions.busy.value}
          onPress={() => (discardRequested.value = true)}
        />
      ) : null}
    </Sheet>
  );
}
