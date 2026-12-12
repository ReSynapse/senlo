import { createModel, effect, signal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import * as contracts from "../contracts/chat.ts";

type Settings = typeof contracts.getChat.response._output;
export type ChatSummary = {
  text: string;
  /** `[n]` in the summary opens `sources[n-1]`. */
  sources: string[];
  unverifiedLinks: string[];
  omitted: number;
};

/**
 * "Summarize" in the reader: one unsaved summary of a conversation. Opening it
 * shows what will be sent and to which model; only confirming sends the
 * message IDs, which the server reads again under the caller's membership.
 */
export const ChatSummaryModel = createModel((api: ApiClient) => {
  const open = signal(false),
    settings = signal<Settings | null>(null),
    summary = signal<ChatSummary | null>(null),
    busy = signal(false),
    error = signal<string | null>(null);
  let controller = new AbortController();
  effect(() => () => controller.abort());

  function close() {
    controller.abort();
    controller = new AbortController();
    open.value = false;
    summary.value = null;
    busy.value = false;
    error.value = null;
  }

  return {
    open,
    settings,
    summary,
    busy,
    error,
    close,
    /** Shows the disclosure; nothing is sent yet. */
    async start() {
      close();
      open.value = true;
      const signal = controller.signal;
      try {
        const result = await api.call(contracts.getChat, { signal });
        if (!signal.aborted) settings.value = result;
      } catch (caught) {
        if (!signal.aborted) error.value = errorMessage(caught);
      }
    },
    async confirm(mailIds: string[]) {
      if (busy.peek() || !mailIds.length) return;
      const signal = controller.signal;
      busy.value = true;
      error.value = null;
      try {
        const result = await api.call(contracts.summarizeChatMail, {
          body: { mailIds: mailIds.slice(-contracts.MAX_CHAT_MAILS) },
          signal,
        });
        if (signal.aborted) return;
        summary.value = {
          text: result.summary,
          sources: result.sources,
          unverifiedLinks: result.unverifiedLinks,
          omitted: result.omittedMailIds.length,
        };
        if (settings.peek()) settings.value = { ...settings.peek()!, budget: result.budget };
      } catch (caught) {
        if (!signal.aborted) error.value = errorMessage(caught);
      } finally {
        if (!signal.aborted) busy.value = false;
      }
    },
  };
});

export type ChatSummaryModel = InstanceType<typeof ChatSummaryModel>;
