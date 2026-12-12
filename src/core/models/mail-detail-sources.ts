import { createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import { listMail } from "../contracts/mail.ts";
export const MailDetailSourcesModel = createModel(
  (api: ApiClient, context: ReadonlySignal<{ key: string; mailboxId: string } | null>) => {
    const messages = signal<{ id: string; subject: string }[]>([]),
      selected = signal(""),
      cursor = signal<string | null>(null),
      busy = signal(false),
      error = signal<string | null>(null);
    let epoch = 0,
      controller = new AbortController();
    async function load(more = false) {
      const scope = context.peek();
      if (!scope || busy.peek() || (more && !cursor.peek())) return;
      const version = epoch;
      busy.value = true;
      error.value = null;
      try {
        const result = await api.call(listMail, {
          query: {
            mailboxId: scope.mailboxId,
            cursor: more ? (cursor.peek() ?? undefined) : undefined,
          },
          signal: controller.signal,
        });
        if (epoch !== version || controller.signal.aborted) return;
        const received = result.messages
          .filter((message) => message.originFolder !== "drafts" && message.folder !== "drafts")
          .map(({ id, subject }) => ({ id, subject }));
        messages.value = more ? [...messages.peek(), ...received] : received;
        cursor.value = result.nextCursor;
      } catch (caught) {
        if (epoch === version && !controller.signal.aborted) error.value = errorMessage(caught);
      } finally {
        if (epoch === version) busy.value = false;
      }
    }
    effect(() => {
      void context.value?.key;
      epoch++;
      controller.abort();
      controller = new AbortController();
      messages.value = [];
      selected.value = "";
      cursor.value = null;
      busy.value = false;
      error.value = null;
      if (context.peek()) void load();
      return () => {
        epoch++;
        controller.abort();
      };
    });
    return { messages, selected, cursor, busy, error, load };
  },
);
