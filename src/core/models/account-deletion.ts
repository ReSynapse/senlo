import { batch, computed, createModel, effect, signal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import * as c from "../contracts/account-deletion.ts";
import { verifyAccountPrimary } from "../contracts/account-security.ts";
import type { SessionModel } from "./session.ts";
import type { z } from "zod";

type Preview = z.output<typeof c.getAccountDeletion.response>;

/** What happens to one workspace when the account is deleted. */
export function accountDeletionOutcome(item: c.AccountDeletionWorkspace) {
  if (item.outcome === "delete") return "Deleted with its mail, files and settings.";
  if (item.outcome === "leave") return "You leave it. Its mail stays with the other members.";
  if (item.reason === "paid_plan") return "Cancel its subscription first.";
  if (item.reason === "domain_purchase") return "Finish or cancel its domain purchase first.";
  return "Make another member an owner first.";
}

/** Permanent account deletion: preview, typed email, password (or a fresh SSO
 * sign-in) and the MFA action proof requested by the protected fetch. */
export const AccountDeletionModel = createModel((api: ApiClient, session: SessionModel) => {
  const preview = signal<Preview | null>(null),
    password = signal(""),
    confirmation = signal(""),
    busy = signal(false),
    error = signal<string | null>(null);
  let generation = 0,
    controller: AbortController | null = null;
  function reset() {
    generation++;
    controller?.abort();
    controller = null;
    batch(() => {
      preview.value = null;
      password.value = "";
      confirmation.value = "";
      busy.value = false;
      error.value = null;
    });
  }
  let identity: string | null | undefined;
  effect(() => {
    const account = session.user.value?.id ?? null;
    if (account !== identity) {
      identity = account;
      reset();
    }
  });
  effect(() => () => reset());

  async function run(
    work: (signal: AbortSignal, current: () => boolean) => Promise<boolean | void>,
  ) {
    if (busy.peek() || !session.user.peek()) return false;
    const version = ++generation,
      request = new AbortController();
    controller = request;
    busy.value = true;
    error.value = null;
    const current = () => version === generation && !request.signal.aborted;
    try {
      // A completed deletion expires the session, which resets this model.
      return (await work(request.signal, current)) === true || current();
    } catch (caught) {
      if (current()) error.value = errorMessage(caught);
      return false;
    } finally {
      if (current()) {
        busy.value = false;
        password.value = "";
        controller = null;
      }
    }
  }
  const blocked = computed(
    () => preview.value?.workspaces.some((item) => item.outcome === "blocked") ?? false,
  );
  return {
    preview,
    password,
    confirmation,
    busy,
    error,
    blocked,
    canDelete: computed(() => {
      const email = session.user.value?.email.toLowerCase();
      return Boolean(
        preview.value &&
        !blocked.value &&
        !busy.value &&
        email &&
        confirmation.value.trim().toLowerCase() === email &&
        (!preview.value.passwordAvailable || password.value),
      );
    }),
    load: () =>
      run(async (signal, current) => {
        const result = await api.call(c.getAccountDeletion, { signal });
        if (current()) preview.value = result;
      }),
    async submit() {
      const loaded = preview.peek(),
        secret = password.peek(),
        typed = confirmation.peek();
      if (!loaded || blocked.peek()) return false;
      return run(async (signal, current) => {
        if (loaded.passwordAvailable)
          await api.call(verifyAccountPrimary, { body: { password: secret }, signal });
        if (!current()) return;
        await api.call(c.deleteAccount, { body: { confirmation: typed }, signal });
        if (!current()) return;
        session.expire("deleted");
        return true;
      });
    },
    reset,
  };
});
export type AccountDeletionModel = InstanceType<typeof AccountDeletionModel>;
