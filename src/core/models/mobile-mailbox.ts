import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import type { ApiClient } from "../api/client.ts";
import { errorMessage } from "../api/client.ts";
import type { AuthPort } from "../auth/port.ts";
import type { CalendarEvent, Mail } from "../contracts/mail.ts";
import { getMail } from "../contracts/mail.ts";
import { MailModel } from "./mail.ts";
import { CalendarModel } from "./calendar.ts";
import {
  ComposerModel,
  compositionForMessage,
  type Composition,
  type DraftRecoveryStore,
} from "./composer.ts";
import type { SessionModel } from "./session.ts";
import { AttachmentsModel } from "./attachments.ts";
import { NativeFilesModel, unavailableNativeFiles, type NativeFilesPort } from "./native-files.ts";
import { SendIntentsModel, type SendIntentRecoveryStore } from "./send-intents.ts";
import { MailSendRecoveryModel } from "./mail-send-recovery.ts";
import type { EventCreationModel } from "./event-creation.ts";
import { MailConversationsModel } from "./mail-conversations.ts";
import { CategorySuggestionsModel } from "./category-suggestions.ts";
import { CategoryAutomationsModel } from "./category-automations.ts";

export interface MobileSendPlatform {
  recovery: SendIntentRecoveryStore;
  newId(): string;
  context: ReadonlySignal<string | null>;
  role: ReadonlySignal<string | undefined>;
  canManage: ReadonlySignal<boolean>;
}
const unavailableSendRecovery: SendIntentRecoveryStore = {
  read() {
    throw new Error("Send recovery unavailable");
  },
  write() {
    throw new Error("Send recovery unavailable");
  },
  remove() {
    throw new Error("Send recovery unavailable");
  },
};

/** Native navigation and orchestration, without platform APIs or authority. */
export const MobileMailboxModel = createModel(
  (
    api: ApiClient,
    session: SessionModel,
    context: ReadonlySignal<string | null>,
    recovery: DraftRecoveryStore,
    timezone: string,
    auth: AuthPort,
    verificationCallback: string,
    filesPort: NativeFilesPort = unavailableNativeFiles,
    sendPlatform?: MobileSendPlatform,
    eventCreations?: EventCreationModel,
  ) => {
    // Bound to the account/workspace context: the read cache is scoped to it and
    // `readyContext` (conversations, suggestions, automations) settles on it.
    const mail = new MailModel(api, context),
      // Week first, like the web calendar; phones list the week.
      calendar = new CalendarModel(api, timezone, undefined, eventCreations, "week"),
      sendIntents = new SendIntentsModel(
        api,
        mail,
        sendPlatform?.recovery ?? unavailableSendRecovery,
        sendPlatform?.newId ??
          (() => {
            throw new Error("Send identity unavailable");
          }),
      ),
      composer = new ComposerModel(mail, recovery, sendIntents, sendPlatform?.newId);
    const sendContext = computed(() => {
      const key = context.value,
        settled = sendPlatform?.context.value;
      return key && settled === key ? key : null;
    });
    const reviewContext = computed(() => {
      const key = sendContext.value,
        role = sendPlatform?.role.value;
      return key && role ? `${key}:${role}` : null;
    });
    const canReview = computed(() => Boolean(sendPlatform?.canManage.value));
    const deliveryRecovery = new MailSendRecoveryModel(
      api,
      reviewContext,
      mail.selected,
      canReview,
      sendPlatform?.newId ??
        (() => {
          throw new Error("Send identity unavailable");
        }),
      mail.acceptMessage,
    );
    // The same list, conversation and category models the web mailbox uses.
    const conversations = new MailConversationsModel(api, mail, mail.readyContext),
      categorySuggestions = new CategorySuggestionsModel(api, mail),
      categoryAutomations = new CategoryAutomationsModel(
        api,
        mail,
        computed(() => Boolean(sendPlatform?.canManage.value)),
      );
    const readerFiles = new AttachmentsModel(api),
      draftFiles = new AttachmentsModel(api, sendPlatform && (() => sendPlatform.newId()));
    const readerFileActions = new NativeFilesModel(readerFiles, filesPort);
    const draftFileActions = new NativeFilesModel(
      draftFiles,
      filesPort,
      computed(() => composer.canSave.value),
    );
    const filesBlockSend = computed(
      () =>
        draftFileActions.busy.value ||
        (Boolean(composer.draftId.value) && draftFiles.status.value !== "ready"),
    );
    effect(() => {
      readerFiles.setContext(context.value, mail.selectedId.value);
      draftFiles.setContext(
        context.value,
        composer.opened.value ? (composer.draftId.value ?? null) : null,
      );
    });
    const section = signal<"mail" | "calendar" | "settings">("mail"),
      replacement = signal<Composition | null>(null),
      signOutRequested = signal(false),
      eventEditor = signal<{ existing: CalendarEvent | null; source: Mail | null } | null>(null);
    let generation = 0,
      editorVersion = 0;
    const verificationPending = signal(false),
      verificationError = signal<string | null>(null),
      verificationNotice = signal("");
    effect(() => {
      const key = context.value;
      generation++;
      editorVersion++;
      mail.reset();
      calendar.reset();
      composer.setContext(key);
      section.value = "mail";
      replacement.value = null;
      eventEditor.value = null;
      signOutRequested.value = false;
      verificationPending.value = false;
      verificationError.value = null;
      verificationNotice.value = "";
      if (key) void mail.load();
    });
    effect(() => () => {
      generation++;
      editorVersion++;
      mail.reset();
      calendar.reset();
      composer.setContext(null);
      // createModel captures nested model effects and disposes them with this model.
    });
    // Composition text can remain open while authority settles; send operations
    // must abort before asynchronous native cookie lookup can cross accounts.
    effect(() => sendIntents.setContext(sendContext.value));
    function compose(message?: Mail, reply: boolean | "all" = false) {
      if (!context.peek() || mail.status.peek() !== "ready" || composer.saving.peek()) return;
      if (!message && composer.dirty.peek()) {
        composer.resume();
        return;
      }
      if (message?.folder === "drafts" && message.deliveryState !== "idle") {
        mail.error.value =
          "This draft is locked. Check its delivery state before sending another copy.";
        return;
      }
      try {
        const input = compositionForMessage(
          message,
          mail.mailboxes.peek(),
          reply === "all" ? "all" : reply ? "reply" : false,
        );
        if (!composer.start(input)) replacement.value = input;
      } catch (caught) {
        mail.error.value = errorMessage(caught);
      }
    }
    /** `send` as `{ at }` holds the saved draft until then: scheduled and undo send (ADR 0218). */
    async function saveComposition(send: boolean | { at: number } = false, keepOpen = false) {
      if (draftFileActions.busy.peek() || (send && filesBlockSend.peek())) {
        composer.error.value =
          "Wait for file work to finish and refresh the file list before sending. Your draft text is kept.";
        return false;
      }
      return composer.save(send, keepOpen);
    }
    return {
      mail,
      calendar,
      composer,
      conversations,
      categorySuggestions,
      categoryAutomations,
      sendIntents,
      deliveryRecovery,
      canReview,
      readerFiles,
      draftFiles,
      readerFileActions,
      draftFileActions,
      filesBlockSend,
      saveComposition,
      section,
      /** Capture once for this import-sheet visit. Context replacement or model
       * disposal invalidates the callback, even if the same account returns. */
      captureImportReturn() {
        const owner = context.peek(),
          version = generation;
        let used = false;
        return async (completed: boolean) => {
          if (used) return false;
          used = true;
          if (
            !completed ||
            !owner ||
            context.peek() !== owner ||
            version !== generation ||
            mail.status.peek() !== "ready"
          )
            return false;
          // A list-only refresh preserves filters, reader and unsaved composition.
          await mail.refreshMail();
          return version === generation && context.peek() === owner;
        };
      },
      replacement,
      signOutRequested,
      eventEditor,
      loading: computed(() => mail.status.value === "loading"),
      verificationPending,
      verificationError,
      verificationNotice,
      async sendVerification() {
        const user = session.user.peek(),
          version = generation;
        if (!user || verificationPending.peek()) return false;
        verificationPending.value = true;
        verificationError.value = null;
        try {
          await auth.sendVerificationEmail(user.email, verificationCallback);
          if (version !== generation) return false;
          verificationNotice.value =
            "Check your recovery email for the verification link, then refresh your account here.";
          return true;
        } catch (caught) {
          if (version === generation) verificationError.value = errorMessage(caught);
          return false;
        } finally {
          if (version === generation) verificationPending.value = false;
        }
      },
      compose,
      replaceComposition() {
        const input = replacement.peek();
        if (!input || !composer.discard()) return;
        replacement.value = null;
        composer.start(input);
      },
      showCalendar() {
        section.value = "calendar";
        if (calendar.status.peek() === "idle") void calendar.load();
      },
      createEvent(source: Mail | null = null) {
        if (!context.peek() || calendar.busy.peek()) return;
        editorVersion++;
        eventEditor.value = { existing: null, source };
      },
      closeEvent() {
        if (calendar.busy.peek()) return;
        editorVersion++;
        eventEditor.value = null;
      },
      async editEvent(id: string) {
        if (!context.peek() || calendar.busy.peek()) return false;
        const version = generation,
          request = ++editorVersion;
        const existing = await calendar.read(id);
        if (version !== generation || request !== editorVersion || !existing) return false;
        let source: Mail | null = null;
        if (existing.sourceMailId) {
          try {
            source = (await api.call(getMail, { params: { id: existing.sourceMailId } })).message;
          } catch {
            /* The original event link remains authoritative even if its mail cannot be read. */
          }
        }
        if (version !== generation || request !== editorVersion) return false;
        eventEditor.value = { existing, source };
        return true;
      },
      async openSource(event: CalendarEvent) {
        const version = generation;
        if (!event.sourceMailId) return false;
        const ok = await mail.openById(event.sourceMailId);
        if (version !== generation || !ok) return false;
        section.value = "mail";
        return true;
      },
      back() {
        if (composer.opened.peek()) {
          composer.close();
          return true;
        }
        if (eventEditor.peek()) {
          if (calendar.busy.peek()) return true;
          editorVersion++;
          eventEditor.value = null;
          return true;
        }
        if (mail.selectedId.peek()) {
          mail.selectedId.value = null;
          return true;
        }
        if (section.peek() !== "mail") {
          section.value = "mail";
          return true;
        }
        return false;
      },
      async signOut(choice?: "save" | "discard") {
        if (composer.saving.peek() || session.pending.peek()) return false;
        if (composer.dirty.peek() && !choice) {
          signOutRequested.value = true;
          return false;
        }
        const version = generation;
        if (choice === "save" && !(await saveComposition())) return false;
        if (version !== generation) return false;
        if (choice === "discard") composer.discard();
        sendIntents.setContext(null);
        const ok = await session.signOut();
        if (ok) {
          composer.logout();
          sendIntents.logout();
        } else sendIntents.setContext(sendContext.peek());
        if (version === generation) signOutRequested.value = !ok;
        return ok;
      },
    };
  },
);
export type MobileMailboxModel = InstanceType<typeof MobileMailboxModel>;
