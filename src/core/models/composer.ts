import {
  batch,
  computed,
  createModel,
  effect,
  signal,
  type ReadonlySignal,
} from "@preact/signals-core";
import { z } from "zod";
import {
  draftInput,
  draftSnapshot,
  draftSnapshotSchema,
  sendableDraftInput,
  type DraftSnapshot,
  type Mail,
  draftCreationResult,
  draftCreationRequestId,
  SENDING_STOPPED_MESSAGE,
} from "../contracts/mail.ts";
import { signatureBlock, signatureTail } from "../contracts/mailbox-settings.ts";
import { parseMailRecipients, replyRecipients } from "../mail-recipients.ts";
import type { MailModel } from "./mail.ts";
import type { SendIntentsModel } from "./send-intents.ts";

export { forwardComposition } from "../mail-forward.ts";
export interface DraftRecoveryStore {
  read(key: string): string | null;
  write(key: string, value: string): void;
  remove(key: string): void;
  clear(): void;
}
export interface ComposerMail {
  saveDraft: MailModel["saveDraft"];
  readDraft: MailModel["readDraft"];
  draftConflict: ReadonlySignal<boolean>;
  creationReplayed: ReadonlySignal<boolean>;
  checkDraftCreation: MailModel["checkDraftCreation"];
  cancelDraftCreation: MailModel["cancelDraftCreation"];
  error: ReadonlySignal<string | null>;
  status: ReadonlySignal<"idle" | "loading" | "ready" | "error">;
  busy: ReadonlySignal<boolean>;
  /** The operator paused sending for the workspace (ADR 0154). */
  sendingStopped?: ReadonlySignal<boolean>;
  /** Holds a saved draft until a time: scheduled send and undo send (ADR 0218). */
  schedule?: MailModel["schedule"];
}
const pendingCreationSchema = z
  .object({ requestId: draftCreationRequestId, input: draftInput })
  .strict();
type PendingCreation = z.output<typeof pendingCreationSchema>;
const recoverySchema = draftInput
  .extend({
    draftId: z.string().max(64).optional(),
    expected: draftSnapshotSchema.optional(),
    creation: pendingCreationSchema.optional(),
  })
  .strict();
export type Composition = z.input<typeof recoverySchema>;

/** Both platforms prepare replies from the same canonical, non-BCC recipient rules. */
export function compositionForMessage(
  message: Mail | undefined,
  mailboxes: readonly { id: string; address: string }[],
  reply: false | "reply" | "all" = false,
): Composition {
  // A list row's preview is not the draft: editing it would save a cut body.
  if (!reply && message?.preview)
    throw new Error("This draft is still opening. Try again in a moment.");
  const recipients =
    message && reply
      ? replyRecipients(
          message,
          mailboxes.map((box) => box.address),
          reply === "all",
        )
      : null;
  return {
    mailboxId: message?.mailboxId || mailboxes[0]?.id || "",
    to: recipients ? recipients.to.join(", ") : message?.to || "",
    cc: recipients ? recipients.cc.join(", ") : message?.cc || "",
    bcc: recipients ? "" : message?.bcc || "",
    subject: reply
      ? `Re: ${message?.subject.replace(/^Re:\s*/i, "") || ""}`
      : message?.subject || "",
    text: reply ? "" : message?.text || "",
    ...(!reply && message?.signatureLogoUrl ? { signatureLogoUrl: message.signatureLogoUrl } : {}),
    draftId: reply ? undefined : message?.id,
    expected: !reply && message ? draftSnapshot(message) : undefined,
    replyToId: reply ? message?.id || null : message?.replyToId || null,
  };
}

/** A new message to a newsletter's List-Unsubscribe mailto address, sent from
 * the mailbox the newsletter reached. */
export function unsubscribeComposition(
  message: Pick<Mail, "mailboxId" | "unsubscribe">,
  mailboxes: readonly { id: string; address: string }[],
): Composition {
  const target = message.unsubscribe?.mailto;
  if (!target) throw new Error("This sender doesn’t offer an unsubscribe address.");
  return {
    mailboxId: mailboxes.some((box) => box.id === message.mailboxId)
      ? message.mailboxId
      : mailboxes[0]?.id || "",
    to: target.address,
    cc: "",
    bcc: "",
    subject: target.subject,
    text: "",
    replyToId: null,
  };
}

/** One unfinished composition per user/workspace; storage is supplied by the platform. */
export const ComposerModel = createModel(
  (
    mail: ComposerMail,
    recovery: DraftRecoveryStore,
    sendIntents?: Pick<
      SendIntentsModel,
      "send" | "setContext" | "error" | "ready" | "pendingRecords"
    >,
    newId?: () => string,
  ) => {
    const opened = signal(false),
      active = signal(false),
      saving = signal(false);
    const draftId = signal<string | undefined>(undefined),
      replyId = signal<string | null>(null);
    const fromId = signal(""),
      to = signal(""),
      cc = signal(""),
      bcc = signal(""),
      subject = signal(""),
      body = signal("");
    const error = signal<string | null>(null),
      recoveryError = signal<string | null>(null);
    const deliveryBlocked = signal(false),
      context = signal<string | null>(null);
    const baseline = signal("");
    const pendingCreation = signal<PendingCreation | null>(null),
      creationState = signal<"unknown" | "missing" | "removed" | null>(null),
      notice = signal<string | null>(null);
    const expected = signal<DraftSnapshot | undefined>(undefined),
      conflict = signal(false),
      reviewedDraft = signal<Mail | null>(null);
    const navigationKey = signal<string | null>(null);
    /** The signature text this composition carries untouched at the end of its
     * body; "" before one was added. Null for saved drafts and recovered text,
     * which are never changed (ADR 0231). */
    const signature = signal<string | null>(null);
    const logo = signal<{ url: string; mailboxId: string; suffix: string; removed?: true } | null>(
      null,
    );
    const signatureLogo = computed(() => {
      const choice = logo.value,
        mailboxId = fromId.value,
        text = body.value;
      return choice &&
        !choice.removed &&
        choice.mailboxId === mailboxId &&
        text.endsWith(choice.suffix)
        ? choice.url
        : undefined;
    });
    const parked = new Map<string, Composition>();
    let generation = 0;
    effect(() => () => {
      generation++;
    });
    const value = () => ({
      mailboxId: fromId.peek(),
      to: to.peek(),
      cc: cc.peek(),
      bcc: bcc.peek(),
      subject: subject.peek(),
      text: body.peek(),
      ...(signatureLogo.peek() ? { signatureLogoUrl: signatureLogo.peek() } : {}),
      replyToId: replyId.peek(),
      draftId: draftId.peek(),
      expected: expected.peek(),
      creation: pendingCreation.peek() ?? undefined,
    });
    const serialized = computed(() =>
      JSON.stringify({
        mailboxId: fromId.value,
        to: to.value,
        cc: cc.value,
        bcc: bcc.value,
        subject: subject.value,
        text: body.value,
        ...(signatureLogo.value ? { signatureLogoUrl: signatureLogo.value } : {}),
        replyToId: replyId.value,
        draftId: draftId.value,
        expected: expected.value,
        creation: pendingCreation.value ?? undefined,
      }),
    );
    const dirty = computed(
      () => active.value && (conflict.value || serialized.value !== baseline.value),
    );
    /** Body text last loaded or saved; null for recovered text the server has not seen. */
    const savedText = computed((): string | null => {
      if (!baseline.value) return null;
      return (JSON.parse(baseline.value) as { text: string }).text;
    });
    const mailboxReady = computed(() => mail.status.value === "ready" && !mail.busy.value);
    const canSave = computed(
      () =>
        Boolean(context.value) &&
        active.value &&
        mailboxReady.value &&
        !saving.value &&
        !conflict.value &&
        !pendingCreation.value &&
        !deliveryBlocked.value,
    );
    /** Nothing written yet: an empty body, or only the untouched signature. */
    const blank = computed(() => {
      const text = body.value.trim(),
        block = signature.value;
      return !text || (block ? text === block.trim() : false);
    });
    const sendable = computed(() =>
      sendableDraftInput.safeParse({
        mailboxId: fromId.value,
        to: to.value,
        cc: cc.value,
        bcc: bcc.value,
        subject: subject.value,
        text: blank.value ? "" : body.value,
        replyToId: replyId.value,
      }),
    );
    const canSend = computed(
      () =>
        sendable.value.success &&
        !conflict.value &&
        !pendingCreation.value &&
        !deliveryBlocked.value &&
        !sendBlockedReason.value,
    );
    /** Why Send is unavailable for missing content; address errors explain themselves. */
    const sendHint = computed(() => {
      const result = sendable.value,
        noRecipient = !to.value.trim() && !cc.value.trim() && !bcc.value.trim(),
        noSubject = !subject.value.trim(),
        noBody = blank.value;
      if (result.success) return null;
      const fields = new Set(result.error.issues.map((issue) => issue.path[0]));
      if (fields.has("mailboxId")) return "Choose a sender address to send.";
      if (fields.has("to") && noRecipient) return "Add a recipient to send.";
      if (fields.has("subject") && noSubject) return "Add a subject to send.";
      if (fields.has("text") && noBody) return "Write a message to send.";
      return null;
    });
    const sendBlockedReason = sendIntents
      ? computed(() => {
          const ready = sendIntents.ready.value,
            problem = sendIntents.error.value,
            pending = sendIntents.pendingRecords.value,
            id = draftId.value;
          if (mail.sendingStopped?.value) return SENDING_STOPPED_MESSAGE;
          if (!ready) return problem || "Load send-intent recovery before sending.";
          if (id && pending.some((record) => record.mailId === id))
            return "This draft has a saved send intent. Check its delivery journal before retrying.";
          return null;
        })
      : computed(() => "Send recovery is unavailable. Save this draft until sending is ready.");
    const recipientError = computed(() => {
      // An empty envelope is unfinished, not wrong; Send stays disabled without a warning.
      if (!to.value.trim() && !cc.value.trim() && !bcc.value.trim()) return null;
      try {
        parseMailRecipients({ to: to.value, cc: cc.value, bcc: bcc.value }, { requireTo: false });
        return null;
      } catch {
        return "Finish each comma-separated email address in To, CC and BCC (up to 50 recipients). You can still save an unfinished draft.";
      }
    });
    function assign(input: Composition) {
      fromId.value = input.mailboxId;
      to.value = input.to ?? "";
      cc.value = input.cc ?? "";
      bcc.value = input.bcc ?? "";
      subject.value = input.subject ?? "";
      body.value = input.text ?? "";
      const footer = input.signatureLogoUrl && signatureTail(body.peek());
      logo.value =
        input.signatureLogoUrl && footer
          ? { url: input.signatureLogoUrl, mailboxId: input.mailboxId, suffix: footer }
          : null;
      replyId.value = input.replyToId ?? null;
      draftId.value = input.draftId;
      expected.value = input.expected;
      pendingCreation.value = input.creation ? freezeCreation(input.creation) : null;
      creationState.value = input.creation ? "unknown" : null;
    }
    effect(() => {
      const key = context.value,
        changed = dirty.value,
        content = serialized.value;
      if (!key) return;
      try {
        if (changed) recovery.write(key, content);
        else recovery.remove(key);
        recoveryError.value = null;
      } catch {
        recoveryError.value = "Draft recovery is unavailable. Save your draft before leaving.";
      }
    });
    function setContext(key: string | null) {
      if (key === context.peek()) return;
      generation++;
      opened.value = false;
      active.value = false;
      saving.value = false;
      error.value = null;
      notice.value = null;
      recoveryError.value = null;
      deliveryBlocked.value = false;
      conflict.value = false;
      reviewedDraft.value = null;
      assign({ mailboxId: "" });
      signature.value = null;
      deferredSignature = null;
      baseline.value = serialized.peek();
      parked.clear();
      navigationKey.value = null;
      context.value = key;
      sendIntents?.setContext(key);
      if (!key) return;
      try {
        const stored = recovery.read(key);
        if (!stored) return;
        const input = recoverySchema.safeParse(JSON.parse(stored));
        if (!input.success) {
          recovery.remove(key);
          return;
        }
        assign(input.data);
        baseline.value = ""; // Recovered text has not yet been saved to the server.
        active.value = true;
      } catch {
        recoveryError.value = "Draft recovery is unavailable. Save your draft before leaving.";
      }
    }
    function discard() {
      if (saving.peek()) return false;
      if (pendingCreation.peek()) {
        opened.value = true;
        error.value = "Check or cancel the earlier save before discarding this draft.";
        return false;
      }
      if (navigationKey.peek()) parked.delete(navigationKey.peek()!);
      navigationKey.value = null;
      active.value = false;
      opened.value = false;
      error.value = null;
      deliveryBlocked.value = false;
      conflict.value = false;
      reviewedDraft.value = null;
      notice.value = null;
      return true;
    }
    function start(input: Composition) {
      if (!context.peek() || saving.peek() || dirty.peek()) return false;
      // One update, so observers never see the new fields beside the old signature state.
      batch(() => {
        assign(input);
        // Only a message started empty here can take a signature; a saved draft keeps its text.
        signature.value = input.draftId || input.text || input.creation ? null : "";
        deferredSignature = null;
        baseline.value = serialized.peek();
        active.value = true;
        opened.value = true;
        deliveryBlocked.value = false;
        conflict.value = false;
        reviewedDraft.value = null;
        error.value = null;
        notice.value = null;
      });
      return true;
    }
    /** `send` as `{ at }` holds the saved draft until then instead of sending now. */
    async function save(send: boolean | { at: number } = false, keepOpen = false) {
      if (!context.peek() || saving.peek() || deliveryBlocked.peek()) return false;
      if (pendingCreation.peek()) {
        opened.value = true;
        error.value = "Check the earlier draft save before saving again. Your edits are kept.";
        return false;
      }
      if (conflict.peek()) {
        opened.value = true;
        error.value = "Review the saved version before saving. Your edits are kept.";
        return false;
      }
      if (!mailboxReady.peek()) {
        error.value =
          "Wait for the mailbox to finish loading or working before saving. Your draft text is kept.";
        return false;
      }
      if (send && sendBlockedReason.peek()) {
        error.value = sendBlockedReason.peek();
        return false;
      }
      if (send && !canSend.peek()) {
        error.value = "Finish the recipient lists, subject and message before sending.";
        return false;
      }
      const version = generation,
        content = value();
      saving.value = true;
      error.value = null;
      notice.value = null;
      try {
        const { draftId: id, expected: previous, creation: _creation, ...input } = content;
        let creation: PendingCreation | null = null;
        if (!id) {
          try {
            creation = freezeCreation({
              requestId: z.uuid().parse(newId?.()),
              input: draftInput.parse(input),
            });
            pendingCreation.value = creation;
            creationState.value = "unknown";
            persistCreation();
          } catch {
            // No request was dispatched. Keep ordinary editing/retry available.
            batch(() => {
              pendingCreation.value = null;
              creationState.value = null;
            });
            error.value =
              "Draft save recovery is unavailable. No save was started; your text is kept.";
            return false;
          }
        }
        const saved = await mail.saveDraft(
          creation?.input ?? input,
          id,
          previous,
          creation?.requestId,
          !send,
        );
        if (version !== generation) return false;
        if (!saved) {
          conflict.value = Boolean(id && mail.draftConflict.peek());
          error.value =
            mail.error.peek() ||
            "The draft was not saved. Your text is kept; wait for the mailbox to finish working, then try again.";
          return false;
        }
        // Do not erase edits made by a platform while the request was pending.
        const unchanged =
          JSON.stringify(draftSnapshot(value())) === JSON.stringify(draftSnapshot(content));
        const created = creation ? draftSnapshot(creation.input) : null;
        const changedRemotely =
          created &&
          (saved.folder !== "drafts" ||
            saved.deliveryState !== "idle" ||
            JSON.stringify(draftSnapshot(saved)) !== JSON.stringify(created));
        batch(() => {
          draftId.value = saved.id;
          expected.value = changedRemotely ? created! : draftSnapshot(saved);
          pendingCreation.value = null;
          creationState.value = null;
        });
        if (changedRemotely) {
          baseline.value = JSON.stringify({
            ...content,
            draftId: saved.id,
            expected: created!,
            creation: undefined,
          });
          conflict.value = true;
          opened.value = true;
          error.value =
            "The saved draft changed while this save was unconfirmed. Your edits are kept. Review the saved version.";
          return false;
        }
        if (unchanged) {
          baseline.value = serialized.peek();
          for (const [key, parkedDraft] of parked)
            if (parkedDraft.draftId === saved.id) parked.set(key, value());
        } else
          baseline.value = JSON.stringify({
            ...content,
            draftId: saved.id,
            expected: expected.peek(),
            creation: undefined,
          });
        if (send) {
          if (creation && mail.creationReplayed.peek()) {
            opened.value = true;
            notice.value = "The earlier save was recovered. Review this draft before sending.";
            return false;
          }
          if (!unchanged) {
            error.value =
              "The draft changed while saving. Review the current recipients and message before sending.";
            return false;
          }
          const hold = typeof send === "object" ? send : null;
          const sent = hold
            ? Boolean(
                newId &&
                mail.schedule &&
                (await mail.schedule(saved.id, {
                  intentId: newId(),
                  revision: saved.sendRevision,
                  sendAt: hold.at,
                })),
              )
            : await sendIntents!.send(saved);
          if (version !== generation) return false;
          if (!sent && hold) {
            error.value = mail.error.peek() || "The message was not scheduled. Try again.";
            return false;
          }
          if (!sent) {
            deliveryBlocked.value = true;
            error.value =
              sendIntents!.error.peek() ||
              mail.error.peek() ||
              "Check this draft's delivery state before retrying.";
            return false;
          }
          if (navigationKey.peek()) parked.delete(navigationKey.peek()!);
          for (const [key, parkedDraft] of parked)
            if (parkedDraft.draftId === saved.id) parked.delete(key);
        }
        batch(() => {
          if (unchanged && !keepOpen) {
            active.value = false;
            opened.value = false;
          }
          if (send) navigationKey.value = null;
        });
        return true;
      } finally {
        if (version === generation) saving.value = false;
      }
    }
    function freezeCreation(input: z.input<typeof pendingCreationSchema>): PendingCreation {
      const parsed = pendingCreationSchema.parse(input);
      return Object.freeze({ requestId: parsed.requestId, input: Object.freeze(parsed.input) });
    }
    function persistCreation() {
      const key = context.peek();
      if (!key || !pendingCreation.peek()) throw new Error("Draft save context is missing.");
      const raw = serialized.peek();
      recovery.write(key, raw);
      if (recovery.read(key) !== raw) throw new Error("Draft save recovery did not persist.");
    }
    function retainedCreation() {
      const key = context.peek(),
        pending = pendingCreation.peek();
      if (!key || !pending) return false;
      try {
        const raw = recovery.read(key);
        const stored = raw ? recoverySchema.parse(JSON.parse(raw)).creation : null;
        return JSON.stringify(stored) === JSON.stringify(pending);
      } catch {
        return false;
      }
    }
    function acceptCreation(
      result: z.output<typeof draftCreationResult>,
      pending: PendingCreation,
    ) {
      if (
        result.creation.requestId !== pending.requestId ||
        (result.message && result.message.id !== result.creation.mailId)
      ) {
        error.value = "The saved result does not match this draft request. Check it again.";
        return false;
      }
      if (result.creation.state === "cancelled") {
        batch(() => {
          pendingCreation.value = null;
          creationState.value = null;
          baseline.value = "";
        });
        notice.value =
          "The earlier save was cancelled. Your edits are kept; Save draft starts a new request.";
        return true;
      }
      if (!result.message) {
        creationState.value = "removed";
        error.value = "The earlier save was found, but its draft was removed. Your edits are kept.";
        return true;
      }
      const saved = result.message;
      const reviewed = draftSnapshot(pending.input);
      const changed =
        saved.folder !== "drafts" ||
        saved.deliveryState !== "idle" ||
        JSON.stringify(draftSnapshot(saved)) !== JSON.stringify(reviewed);
      batch(() => {
        draftId.value = saved.id;
        expected.value = reviewed;
        pendingCreation.value = null;
        creationState.value = null;
        baseline.value = JSON.stringify({ ...value(), ...pending.input });
        conflict.value = changed;
      });
      opened.value = true;
      if (changed)
        error.value =
          "The saved draft changed while this save was unconfirmed. Your edits are kept. Review the saved version.";
      else notice.value = "The earlier save was recovered. Review this draft before sending.";
      return true;
    }
    async function settleCreation(action: "check" | "retry" | "cancel") {
      const pending = pendingCreation.peek(),
        version = generation;
      if (!pending || saving.peek() || !context.peek() || !mailboxReady.peek()) return false;
      if (action === "retry" && creationState.peek() !== "missing") return false;
      if (!retainedCreation()) {
        error.value = "Saved draft recovery changed. Reload before continuing.";
        return false;
      }
      saving.value = true;
      error.value = null;
      notice.value = null;
      try {
        if (action === "check") {
          const found = await mail.checkDraftCreation(pending.requestId);
          if (version !== generation) return false;
          if (found && !found.found) {
            creationState.value = "missing";
            return true;
          }
          if (found?.found) return acceptCreation(found.result, pending);
        } else if (action === "cancel") {
          creationState.value = "unknown";
          const result = await mail.cancelDraftCreation(pending.requestId);
          if (version !== generation) return false;
          if (result) return acceptCreation(result, pending);
        } else {
          creationState.value = "unknown";
          const saved = await mail.saveDraft(
            pending.input,
            undefined,
            undefined,
            pending.requestId,
          );
          if (version !== generation) return false;
          if (saved)
            return acceptCreation(
              {
                creation: {
                  requestId: pending.requestId,
                  state: "created",
                  mailId: saved.id,
                  createdAt: 0,
                },
                message: saved,
              },
              pending,
            );
        }
        error.value =
          mail.error.peek() ||
          "The earlier save could not be confirmed. Its request and your edits are kept.";
        return false;
      } finally {
        if (version === generation) saving.value = false;
      }
    }
    async function reviewLatest() {
      const id = draftId.peek(),
        version = generation;
      if (!context.peek() || !id || saving.peek() || deliveryBlocked.peek() || !mailboxReady.peek())
        return false;
      saving.value = true;
      reviewedDraft.value = null;
      error.value = null;
      try {
        const saved = await mail.readDraft(id);
        if (version !== generation) return false;
        if (!saved) {
          error.value =
            mail.error.peek() || "The saved version could not be loaded. Your edits are kept.";
          return false;
        }
        if (saved.folder !== "drafts" || saved.deliveryState !== "idle") {
          error.value =
            "This message is no longer an editable draft. Your unsaved text is kept here.";
          return false;
        }
        reviewedDraft.value = saved;
        return true;
      } finally {
        if (version === generation) saving.value = false;
      }
    }
    function resolveReview(useSaved: boolean) {
      const saved = reviewedDraft.peek();
      if (!saved || saving.peek() || saved.id !== draftId.peek() || deliveryBlocked.peek())
        return false;
      const input = compositionForMessage(saved, []);
      if (useSaved) assign(input);
      else expected.value = input.expected;
      baseline.value = JSON.stringify({ ...value(), ...input });
      if (useSaved)
        for (const [key, parkedDraft] of parked)
          if (parkedDraft.draftId === saved.id) parked.set(key, value());
      conflict.value = false;
      reviewedDraft.value = null;
      error.value = null;
      opened.value = true;
      return true;
    }
    let deferredSignature: {
      text: string | null | undefined;
      logoUrl: string | null | undefined;
    } | null = null;
    effect(() => {
      const blocked =
        saving.value || conflict.value || Boolean(pendingCreation.value) || deliveryBlocked.value;
      if (!blocked && deferredSignature)
        applySignature(deferredSignature.text, deferredSignature.logoUrl);
    });
    /**
     * Puts a mailbox's signature under a message started here, or swaps the one
     * it still carries untouched (the From address changed). A signature the
     * person edited, a saved draft and recovered text are left alone. An
     * untouched composition stays untouched, so closing it saves nothing.
     */
    function applySignature(text: string | null | undefined, logoUrl?: string | null) {
      const current = signature.peek();
      if (!active.peek() || current === null) {
        deferredSignature = null;
        return false;
      }
      // A save or a review is in the way: remember the request, so a From
      // change made meanwhile still swaps the signature once it settles.
      if (saving.peek() || conflict.peek() || pendingCreation.peek() || deliveryBlocked.peek()) {
        deferredSignature = { text, logoUrl };
        return false;
      }
      deferredSignature = null;
      const next = signatureBlock(text),
        value = body.peek();
      const nextLogo = next && logoUrl ? logoUrl : null;
      const previousLogo = logo.peek();
      if (
        next === current &&
        (previousLogo?.url ?? null) === nextLogo &&
        (!nextLogo || previousLogo?.mailboxId === fromId.peek())
      )
        return false;
      if (!value.endsWith(current)) {
        // The signature was edited: it is the person's text now.
        signature.value = null;
        return false;
      }
      const pristine = !dirty.peek();
      batch(() => {
        body.value = value.slice(0, value.length - current.length) + next;
        signature.value = next;
        logo.value = nextLogo ? { url: nextLogo, mailboxId: fromId.peek(), suffix: next } : null;
        if (pristine) baseline.value = serialized.peek();
      });
      return true;
    }
    return {
      opened,
      active,
      dirty,
      blank,
      applySignature,
      signatureLogo,
      removeSignatureLogo() {
        const choice = logo.peek();
        if (choice) logo.value = { ...choice, removed: true };
      },
      savedText,
      saving,
      draftId,
      replyId,
      fromId,
      to,
      cc,
      bcc,
      subject,
      body,
      error,
      notice,
      recoveryError,
      canSend,
      sendHint,
      canSave,
      mailboxReady,
      recipientError,
      deliveryBlocked,
      conflict,
      reviewedDraft,
      reviewLatest,
      resolveReview,
      pendingCreation: pendingCreation as ReadonlySignal<PendingCreation | null>,
      creationState,
      checkCreation: () => settleCreation("check"),
      retryCreation: () => settleCreation("retry"),
      cancelCreation: () => settleCreation("cancel"),
      startNewAfterRemoval() {
        if (saving.peek() || creationState.peek() !== "removed") return false;
        batch(() => {
          pendingCreation.value = null;
          creationState.value = null;
          baseline.value = "";
          error.value = null;
        });
        return true;
      },
      sendBlockedReason,
      setContext,
      start,
      navigationKey,
      bindNavigation(key: string) {
        if (active.peek() && !navigationKey.peek()) navigationKey.value = key;
      },
      async navigate(input: Composition, key: string) {
        const version = generation,
          previous = navigationKey.peek();
        if (!context.peek() || saving.peek()) return false;
        if (deliveryBlocked.peek()) {
          opened.value = true;
          error.value = "Check this draft's delivery before starting another reply.";
          return false;
        }
        if (previous === key && active.peek() && (key !== "new" || dirty.peek())) {
          if (input.draftId && input.draftId === draftId.peek() && !dirty.peek()) {
            assign(input);
            baseline.value = serialized.peek();
            for (const [alias, parkedDraft] of parked)
              if (parkedDraft.draftId === input.draftId) parked.set(alias, value());
          }
          opened.value = true;
          return true;
        }
        if (dirty.peek()) {
          if (!(await save()) || version !== generation) return false;
          if (dirty.peek()) {
            opened.value = true;
            error.value =
              "Your draft changed while saving. Save it again before switching conversations.";
            return false;
          }
        }
        if (version !== generation) return false;
        // Compose is a fresh-message action; saved anonymous drafts stay in Drafts.
        if (previous && previous !== "new" && draftId.peek()) {
          parked.set(previous, value());
          if (parked.size > 20) parked.delete(parked.keys().next().value!);
        }
        const destination = input.draftId || key === "new" ? input : (parked.get(key) ?? input);
        if (!start(destination)) return false;
        navigationKey.value = key;
        return true;
      },
      resume() {
        if (active.peek()) opened.value = true;
      },
      /** Points the reply at other recipients (Reply or Reply all). On an untouched, unsaved
       * reply this is not an edit, so closing it does not save an empty draft. */
      retarget(fields: { to: string; cc: string; replyId: string | null }) {
        const untouched = !dirty.peek() && !draftId.peek();
        batch(() => {
          to.value = fields.to;
          cc.value = fields.cc;
          bcc.value = "";
          replyId.value = fields.replyId;
          if (untouched) baseline.value = serialized.peek();
        });
      },
      close() {
        if (!saving.peek()) opened.value = false;
      },
      /** Closing the editor keeps the text: changes are saved to Drafts first. A save that cannot
       * start keeps local recovery, as `close`; a failed save stays open with its error. */
      async leave() {
        if (saving.peek()) return false;
        if (dirty.peek() && canSave.peek()) {
          const saved = await save();
          if (!saved) opened.value = true;
          else if (active.peek()) opened.value = false;
          return saved;
        }
        opened.value = false;
        return true;
      },
      discard,
      logout() {
        setContext(null);
        try {
          recovery.clear();
        } catch {
          recoveryError.value = "Draft recovery could not be cleared.";
        }
      },
      save,
    };
  },
);
export type ComposerModel = InstanceType<typeof ComposerModel>;
