import { batch, computed, createModel, effect, signal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import { accountName, updateAccountName } from "../contracts/session.ts";
import type { SessionModel } from "./session.ts";

/** Edit the signed-in account's name. A protected account approves the exact
 * request with its action proof, like other account changes. */
export const AccountNameModel = createModel((api: ApiClient, session: SessionModel) => {
  const name = signal(""),
    busy = signal(false),
    error = signal<string | null>(null),
    saved = signal(false),
    // A computed, not a method: model methods run untracked, so a render
    // calling one would never see the field change.
    changed = computed(() => name.value.trim() !== (session.user.value?.name ?? ""));
  let generation = 0,
    controller: AbortController | null = null,
    identity: string | null | undefined;
  function reset(next = "") {
    generation++;
    controller?.abort();
    controller = null;
    batch(() => {
      name.value = next;
      busy.value = false;
      error.value = null;
      saved.value = false;
    });
  }
  effect(() => {
    const account = session.user.value;
    if ((account?.id ?? null) !== identity) {
      identity = account?.id ?? null;
      reset(account?.name ?? "");
    }
  });
  effect(() => () => reset());

  return {
    name,
    busy,
    error,
    saved,
    /** True when the field differs from the saved name. */
    changed,
    async save() {
      const account = session.user.peek();
      if (busy.peek() || !account) return false;
      const parsed = accountName.safeParse(name.peek());
      if (!parsed.success) {
        error.value = parsed.error.issues[0]?.message ?? "Enter your name.";
        return false;
      }
      const version = ++generation,
        request = new AbortController();
      controller = request;
      batch(() => {
        busy.value = true;
        error.value = null;
        saved.value = false;
      });
      const current = () =>
        version === generation && !request.signal.aborted && session.user.peek()?.id === account.id;
      try {
        await api.call(updateAccountName, { body: { name: parsed.data }, signal: request.signal });
        if (!current()) return false;
        session.renamed(account.id, parsed.data);
        batch(() => {
          name.value = parsed.data;
          saved.value = true;
        });
        return true;
      } catch (caught) {
        if (current()) error.value = errorMessage(caught);
        return false;
      } finally {
        if (current()) {
          busy.value = false;
          controller = null;
        }
      }
    },
  };
});
export type AccountNameModel = InstanceType<typeof AccountNameModel>;
