import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import type { ApiClient } from "../api/client.ts";
import { errorMessage } from "../api/client.ts";
import {
  describeMailConversations,
  getMailConversation,
  type Conversation,
} from "../contracts/mail-conversations.ts";
import type { Mail } from "../contracts/mail.ts";
import type { MailModel } from "./mail.ts";

const BATCH = 50;
/** The header fields a descriptor is computed from; a change describes the row again. */
const describedBy = (row: Mail) =>
  JSON.stringify([
    row.mailboxId,
    row.from,
    row.to,
    row.cc,
    row.headerTo,
    row.envelopeTo,
    row.headersKnown,
    row.rfcMessageId,
    row.inReplyTo,
    row.references,
    row.replyToId,
    row.sendRevision,
    row.receivedAt,
  ]);
/** Conversation messages run oldest first. */
const earlierThan = (a: Mail, b: Mail) =>
  a.receivedAt === b.receivedAt ? a.id < b.id : a.receivedAt < b.receivedAt;

/** A read-only projection over owned mail. Folder and mutation authority stay with MailModel. */
export const MailConversationsModel = createModel(
  (
    api: ApiClient,
    mail: Pick<MailModel, "messages" | "filtered" | "selectedId" | "status">,
    context: ReadonlySignal<string | null>,
  ) => {
    const descriptions = signal(new Map<string, Conversation>());
    const conversation = signal<Conversation | null>(null);
    const messages = signal<Mail[]>([]);
    const nextCursor = signal<string | null>(null);
    const status = signal<"idle" | "loading" | "ready" | "error">("idle");
    const error = signal<string | null>(null);
    const groupingError = signal<string | null>(null);
    const loadingEarlier = signal(false);
    // One controller per authority context; descriptor batches share it.
    let descriptionRequest = new AbortController();
    let historyRequest: AbortController | null = null;
    let descriptionVersion = 0,
      historyVersion = 0;
    let previousContext: string | null = null;
    // Mail id -> header fields described (or in flight) for the current context.
    let requested = new Map<string, string>();
    // The selection whose history is on screen; revalidating it never blanks it.
    let shownId: string | null = null;
    /** The selection and the loaded rows of its thread; a change reads the history again. */
    const thread = computed(() => {
      const id = mail.selectedId.value,
        known = descriptions.value,
        rows = mail.messages.value;
      if (!id) return "";
      const own = known.get(id)?.id;
      const self = rows.find((row) => row.id === id);
      const members = own
        ? rows
            .filter((row) => row.id !== id && known.get(row.id)?.id === own)
            .map((row) => [row.id, row.folder, row.sendRevision])
        : [];
      return JSON.stringify([id, self ? [self.folder, self.sendRevision] : null, members]);
    });
    const summaries = computed(() => {
      const found = new Set<string>();
      return mail.filtered.value.filter((row) => {
        const description = descriptions.value.get(row.id);
        const id = row.folder === "drafts" || !description?.linked ? row.id : description.id;
        if (found.has(id)) return false;
        found.add(id);
        return true;
      });
    });
    const selected = computed(
      () => conversation.value || descriptions.value.get(mail.selectedId.value || "") || null,
    );
    effect(() => {
      const key = context.value;
      if (key === previousContext) return;
      previousContext = key;
      descriptionVersion++;
      historyVersion++;
      descriptionRequest.abort();
      descriptionRequest = new AbortController();
      requested = new Map();
      shownId = null;
      historyRequest?.abort();
      descriptions.value = new Map();
      conversation.value = null;
      messages.value = [];
      nextCursor.value = null;
      status.value = "idle";
      error.value = null;
      groupingError.value = null;
      loadingEarlier.value = false;
    });
    /**
     * Describes only rows not yet described with their current headers, in
     * parallel batches, and merges the answers into `descriptions`. A failed
     * batch is asked again on the next list change.
     */
    async function describe() {
      const key = context.peek(),
        version = descriptionVersion,
        controller = descriptionRequest;
      if (!key || mail.status.peek() !== "ready") return;
      const wanted: [string, string][] = [];
      for (const row of mail.messages.peek()) {
        const fields = describedBy(row);
        if (requested.get(row.id) === fields) continue;
        requested.set(row.id, fields);
        wanted.push([row.id, fields]);
      }
      const current = () =>
        !controller.signal.aborted && key === context.peek() && version === descriptionVersion;
      const batches = [];
      for (let at = 0; at < wanted.length; at += BATCH) batches.push(wanted.slice(at, at + BATCH));
      await Promise.all(
        batches.map(async (batch) => {
          try {
            const result = await api.call(describeMailConversations, {
              body: { ids: batch.map(([id]) => id) },
              signal: controller.signal,
            });
            if (!current()) return;
            const asked = new Map(batch);
            const next = new Map(descriptions.peek());
            // A row whose headers changed meanwhile keeps waiting for its newer answer.
            for (const entry of result.conversations)
              if (requested.get(entry.mailId) === asked.get(entry.mailId))
                next.set(entry.mailId, entry.conversation);
            descriptions.value = next;
            groupingError.value = null;
          } catch (caught) {
            if (!current()) return;
            for (const [id, fields] of batch)
              if (requested.get(id) === fields) requested.delete(id);
            groupingError.value = errorMessage(caught);
          }
        }),
      );
    }
    effect(() => {
      void mail.messages.value;
      const key = context.value,
        ready = mail.status.value === "ready";
      if (key && ready) void describe();
    });
    /** Reads the selection's history; the same selection stays on screen meanwhile. */
    async function refresh() {
      const id = mail.selectedId.peek(),
        key = context.peek(),
        version = ++historyVersion;
      historyRequest?.abort();
      loadingEarlier.value = false;
      const revalidating = Boolean(id) && id === shownId && status.peek() === "ready";
      if (!revalidating) {
        shownId = null;
        conversation.value = null;
        messages.value = [];
        nextCursor.value = null;
        error.value = null;
      }
      if (!id || !key || mail.status.peek() !== "ready") {
        status.value = "idle";
        return;
      }
      const controller = new AbortController();
      historyRequest = controller;
      if (!revalidating) status.value = "loading";
      try {
        const result = await api.call(getMailConversation, {
          params: { id },
          query: {},
          signal: controller.signal,
        });
        if (
          controller.signal.aborted ||
          version !== historyVersion ||
          key !== context.peek() ||
          id !== mail.selectedId.peek()
        )
          return;
        // Earlier pages loaded before a revalidation stay above the fresh page.
        const first = result.messages[0],
          fresh = new Set(result.messages.map((row) => row.id));
        const older =
          revalidating && first && result.nextCursor
            ? messages.peek().filter((row) => !fresh.has(row.id) && earlierThan(row, first))
            : [];
        conversation.value = result.conversation;
        messages.value = [...older, ...result.messages];
        nextCursor.value = older.length ? nextCursor.peek() : result.nextCursor;
        error.value = null;
        shownId = id;
        status.value = "ready";
      } catch (caught) {
        if (
          !controller.signal.aborted &&
          version === historyVersion &&
          key === context.peek() &&
          id === mail.selectedId.peek()
        ) {
          error.value = errorMessage(caught);
          // A failed revalidation keeps the history it already shows.
          if (!revalidating) status.value = "error";
        }
      }
    }
    effect(() => {
      const key = context.value,
        ready = mail.status.value === "ready";
      void thread.value;
      if (key && mail.selectedId.peek() && ready) void refresh();
      else {
        shownId = null;
        historyVersion++;
        historyRequest?.abort();
        conversation.value = null;
        messages.value = [];
        nextCursor.value = null;
        status.value = "idle";
      }
    });
    async function earlier() {
      const id = mail.selectedId.peek(),
        key = context.peek(),
        cursor = nextCursor.peek(),
        version = historyVersion;
      if (!id || !key || !cursor || loadingEarlier.peek() || status.peek() !== "ready") return;
      const controller = historyRequest;
      if (!controller) return;
      loadingEarlier.value = true;
      error.value = null;
      try {
        const result = await api.call(getMailConversation, {
          params: { id },
          query: { cursor },
          signal: controller.signal,
        });
        if (
          controller.signal.aborted ||
          version !== historyVersion ||
          key !== context.peek() ||
          id !== mail.selectedId.peek()
        )
          return;
        const existing = new Set(messages.peek().map((row) => row.id));
        messages.value = [
          ...result.messages.filter((row) => !existing.has(row.id)),
          ...messages.peek(),
        ];
        nextCursor.value = result.nextCursor;
      } catch (caught) {
        if (!controller.signal.aborted && version === historyVersion && key === context.peek())
          error.value = errorMessage(caught);
      } finally {
        if (version === historyVersion && key === context.peek()) loadingEarlier.value = false;
      }
    }
    effect(() => () => {
      descriptionRequest.abort();
      historyRequest?.abort();
    });
    return {
      descriptions,
      selected,
      messages,
      nextCursor,
      status,
      error,
      groupingError,
      loadingEarlier,
      summaries,
      refresh,
      describe,
      earlier,
    };
  },
);
export type MailConversationsModel = InstanceType<typeof MailConversationsModel>;
