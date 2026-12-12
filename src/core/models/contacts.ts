import {
  batch,
  computed,
  createModel,
  effect,
  signal,
  type ReadonlySignal,
} from "@preact/signals-core";
import type { ApiClient } from "../api/client.ts";
import { listContacts, type Contact } from "../contracts/contacts.ts";
import { insertContact, listedAddresses, recipientToken } from "../contacts.ts";

/** How long typing settles before asking for suggestions. */
export const CONTACT_SEARCH_DELAY = 150;

/**
 * Suggestions for one recipient field: people the workspace has corresponded
 * with whose name or address contains the recipient being typed. The platform
 * renders `results` as a listbox and applies `choose()`'s text and caret.
 */
export const ContactSuggestionsModel = createModel(
  (api: ApiClient, context: ReadonlySignal<string | null>, delay = CONTACT_SEARCH_DELAY) => {
    const results = signal<Contact[]>([]),
      active = signal(-1),
      query = signal("");
    const open = computed(() => results.value.length > 0);
    const cache = new Map<string, Contact[]>();
    let controller = new AbortController(),
      timer: ReturnType<typeof setTimeout> | undefined,
      version = 0;
    function close() {
      version++;
      clearTimeout(timer);
      controller.abort();
      batch(() => {
        results.value = [];
        active.value = -1;
      });
    }
    function show(contacts: readonly Contact[], skip: ReadonlySet<string>) {
      const shown = contacts.filter((contact) => !skip.has(contact.address));
      batch(() => {
        results.value = shown;
        active.value = shown.length ? 0 : -1;
      });
    }
    // Another account or workspace starts without the earlier answers.
    effect(() => {
      if (context.value === undefined) return;
      cache.clear();
      query.value = "";
      close();
    });
    effect(() => () => close());
    return {
      results,
      active,
      open,
      query,
      /** Call on every edit with the field's value and caret. */
      input(value: string, caret: number) {
        const token = recipientToken(value, caret);
        // A recipient already written as `Name <address>` needs no suggestion.
        const text = token.text.replace(/^"/, "").trim();
        close();
        query.value = text;
        if (!context.peek() || !text || token.text.includes("<")) return;
        const others = value.slice(0, token.start) + value.slice(token.end),
          skip = listedAddresses(others);
        const key = text.toLowerCase(),
          known = cache.get(key);
        if (known) return show(known, skip);
        const current = ++version,
          request = new AbortController();
        controller = request;
        timer = setTimeout(async () => {
          try {
            const { contacts } = await api.call(listContacts, {
              query: { q: text },
              signal: request.signal,
            });
            if (cache.size > 50) cache.clear();
            cache.set(key, contacts);
            if (current === version) show(contacts, skip);
          } catch {
            // Suggestions are optional; typing an address always works.
          }
        }, delay);
      },
      move(step: 1 | -1) {
        const count = results.peek().length;
        if (!count) return;
        active.value = (active.peek() + step + count) % count;
      },
      close,
      /** The field's new text and caret with the chosen person in place of the typed text. */
      choose(index: number, value: string, caret: number) {
        const contact = results.peek()[index];
        if (!contact) return null;
        close();
        query.value = "";
        return insertContact(value, caret, contact);
      },
    };
  },
);
export type ContactSuggestionsModel = InstanceType<typeof ContactSuggestionsModel>;
