import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import * as contracts from "../contracts/chat.ts";
import { createDraft, getMail, listMail, listMailboxes } from "../contracts/mail.ts";
import { CATCH_UP_QUESTION } from "../chat-provider.ts";
import { compositionForMessage } from "./composer.ts";

type Settings = typeof contracts.getChat.response._output;
/** What the composer shows about a picked message; its text stays on the server. */
export type ChatMail = { id: string; from: string; subject: string; receivedAt: string };
type Answer = {
  role: "assistant";
  content: string;
  omitted: ChatMail[];
  /** `[n]` in the answer opens `sources[n-1]`; null when that message is unknown. */
  sources: (ChatMail | null)[];
  /** Links found in neither the mail nor the question: shown, not clickable. */
  unverifiedLinks: string[];
};
/** What "Search my mail" found, waiting for the person to pick what to send. */
export type ChatFound = {
  question: string;
  searches: string[];
  messages: ChatMail[];
  picked: string[];
};
export type ChatEntry = { role: "user"; content: string } | Answer;

const summary = (message: {
  id: string;
  from: string;
  senderName: string;
  subject: string;
  receivedAt: string;
}): ChatMail => ({
  id: message.id,
  from: message.senderName || message.from,
  subject: message.subject || "(no subject)",
  receivedAt: message.receivedAt,
});

/**
 * One unsaved AI chat for the active workspace. It lives in memory for the tab
 * and is cleared when the workspace changes or the user starts again. Picked
 * mail is sent as IDs; the server reads it again under the caller's membership.
 */
export const ChatModel = createModel(
  (api: ApiClient, workspaceId: ReadonlySignal<string | null>, newId: () => string) => {
    const settings = signal<Settings | null>(null),
      entries = signal<ChatEntry[]>([]),
      attached = signal<ChatMail[]>([]),
      busy = signal(false),
      error = signal<string | null>(null),
      results = signal<ChatMail[]>([]),
      searching = signal(false),
      found = signal<ChatFound | null>(null),
      finding = signal(false);
    let generation = 0,
      controller = new AbortController(),
      workspace: string | null = null;

    function reset() {
      generation++;
      controller.abort();
      controller = new AbortController();
      entries.value = [];
      attached.value = [];
      results.value = [];
      found.value = null;
      busy.value = false;
      finding.value = false;
      error.value = null;
    }
    effect(() => {
      const next = workspaceId.value;
      if (workspace !== null && next !== workspace) {
        reset();
        settings.value = null;
      }
      workspace = next;
    });
    effect(() => () => {
      generation++;
      controller.abort();
    });
    const current = (version: number) => version === generation && !controller.signal.aborted;

    async function load() {
      const version = generation;
      try {
        const result = await api.call(contracts.getChat, { signal: controller.signal });
        if (current(version)) settings.value = result;
      } catch (caught) {
        if (current(version)) error.value = errorMessage(caught);
      }
    }

    function attach(mail: ChatMail) {
      if (attached.peek().some((item) => item.id === mail.id)) return true;
      if (attached.peek().length >= contracts.MAX_CHAT_MAILS) {
        error.value = `Attach at most ${contracts.MAX_CHAT_MAILS} messages.`;
        return false;
      }
      attached.value = [...attached.peek(), mail];
      return true;
    }

    /** Sends the question with the picked mail; the answer is only text. */
    async function ask(question: string) {
      const content = question.trim();
      if (!content || busy.peek()) return false;
      const version = generation,
        picked = attached.peek(),
        history = [...entries.peek(), { role: "user" as const, content }];
      busy.value = true;
      error.value = null;
      try {
        const result = await api.call(contracts.sendChat, {
          body: {
            messages: history.map(({ role, content }) => ({ role, content })),
            mailIds: picked.map((item) => item.id),
          },
          signal: controller.signal,
        });
        if (!current(version)) return false;
        const byId = new Map(picked.map((item) => [item.id, item]));
        entries.value = [
          ...history,
          {
            role: "assistant",
            content: result.reply,
            omitted: picked.filter((item) => result.omittedMailIds.includes(item.id)),
            sources: result.sources.map((id) => byId.get(id) ?? null),
            unverifiedLinks: result.unverifiedLinks,
          },
        ];
        if (settings.peek()) settings.value = { ...settings.peek()!, budget: result.budget };
        return true;
      } catch (caught) {
        if (current(version)) error.value = errorMessage(caught);
        return false;
      } finally {
        if (current(version)) busy.value = false;
      }
    }

    return {
      settings,
      entries,
      attached,
      busy,
      error,
      results,
      searching,
      canAttachMail: computed(() => settings.value?.mailAi !== false),
      load,
      attach,
      detach(id: string) {
        attached.value = attached.peek().filter((item) => item.id !== id);
      },
      /** Picks one message by ID, e.g. from the reader's "Ask about this". */
      async attachById(id: string) {
        const version = generation;
        try {
          const { message } = await api.call(getMail, {
            params: { id },
            signal: controller.signal,
          });
          if (current(version)) attach(summary(message));
        } catch (caught) {
          if (current(version)) error.value = errorMessage(caught);
        }
      },
      async searchMail(query: string) {
        const version = generation;
        const q = query.trim();
        if (!q) {
          results.value = [];
          return;
        }
        searching.value = true;
        try {
          const page = await api.call(listMail, { query: { q }, signal: controller.signal });
          if (current(version)) results.value = page.messages.slice(0, 10).map(summary);
        } catch (caught) {
          if (current(version)) error.value = errorMessage(caught);
        } finally {
          if (current(version)) searching.value = false;
        }
      },
      ask,
      found,
      finding,
      /**
       * Ask-your-inbox, step one: the model turns the question into searches
       * (it sees no mail) and the server returns what matched. Nothing found is
       * sent until the person picks it and asks.
       */
      async findInMail(question: string) {
        const content = question.trim();
        if (!content || finding.peek() || busy.peek()) return false;
        const version = generation;
        finding.value = true;
        error.value = null;
        found.value = null;
        try {
          const result = await api.call(contracts.searchChatMail, {
            body: {
              messages: [...entries.peek(), { role: "user" as const, content }].map(
                ({ role, content }) => ({ role, content }),
              ),
            },
            signal: controller.signal,
          });
          if (!current(version)) return false;
          if (settings.peek()) settings.value = { ...settings.peek()!, budget: result.budget };
          const messages = result.messages.map((message) => ({
            ...message,
            subject: message.subject || "(no subject)",
          }));
          found.value = {
            question: content,
            searches: result.searches.map((search) =>
              [search.text, search.from && `from ${search.from}`].filter(Boolean).join(" "),
            ),
            messages,
            picked: messages.map((message) => message.id),
          };
          return true;
        } catch (caught) {
          if (current(version)) error.value = errorMessage(caught);
          return false;
        } finally {
          if (current(version)) finding.value = false;
        }
      },
      togglePicked(id: string) {
        const current = found.peek();
        if (!current) return;
        found.value = {
          ...current,
          picked: current.picked.includes(id)
            ? current.picked.filter((item) => item !== id)
            : [...current.picked, id],
        };
      },
      dismissFound() {
        found.value = null;
      },
      /** Attaches the picked results and asks the question they were found for. */
      async askWithFound() {
        const current = found.peek();
        if (!current || !current.picked.length) return false;
        for (const message of current.messages)
          if (current.picked.includes(message.id) && !attach(message)) return false;
        found.value = null;
        return ask(current.question);
      },
      /** Attaches unread Inbox mail (at most 20) and returns the catch-up
       * question for the composer; the person reviews both before asking. */
      async catchUp() {
        const version = generation;
        searching.value = true;
        error.value = null;
        try {
          const page = await api.call(listMail, {
            query: { folder: "inbox", unread: "true" },
            signal: controller.signal,
          });
          if (!current(version)) return null;
          const room = contracts.MAX_CHAT_MAILS - attached.peek().length;
          const unread = page.messages.slice(0, Math.max(0, room)).map(summary);
          if (!unread.length) {
            error.value =
              room > 0
                ? "Nothing unread in your Inbox."
                : `Attach at most ${contracts.MAX_CHAT_MAILS} messages.`;
            return null;
          }
          for (const mail of unread) attach(mail);
          return CATCH_UP_QUESTION;
        } catch (caught) {
          if (current(version)) error.value = errorMessage(caught);
          return null;
        } finally {
          if (current(version)) searching.value = false;
        }
      },
      newChat: reset,
      /**
       * Saves an answer as a draft: a reply to the last picked message, or a new
       * message when none is picked. The user reviews and sends it from Mail.
       */
      async useInDraft(answer: string) {
        if (busy.peek()) return null;
        const version = generation,
          source = attached.peek().at(-1);
        busy.value = true;
        error.value = null;
        try {
          const [{ mailboxes }, original] = await Promise.all([
            api.call(listMailboxes, { signal: controller.signal }),
            source
              ? api.call(getMail, { params: { id: source.id }, signal: controller.signal })
              : Promise.resolve(null),
          ]);
          const composition = compositionForMessage(
            original?.message,
            mailboxes,
            original ? "reply" : false,
          );
          const { message } = await api.call(createDraft, {
            body: {
              requestId: newId(),
              mailboxId: composition.mailboxId,
              to: composition.to,
              cc: composition.cc,
              bcc: composition.bcc,
              subject: composition.subject,
              text: answer,
              replyToId: composition.replyToId ?? null,
            },
            signal: controller.signal,
          });
          return current(version) ? message.id : null;
        } catch (caught) {
          if (current(version)) error.value = errorMessage(caught);
          return null;
        } finally {
          if (current(version)) busy.value = false;
        }
      },
    };
  },
);

export type ChatModel = InstanceType<typeof ChatModel>;
