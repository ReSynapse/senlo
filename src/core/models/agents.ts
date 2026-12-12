import { createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import type { z } from "zod";
import { errorMessage, type ApiClient } from "../api/client.ts";
import { grantSchema, listGrants, revokeGrant } from "../contracts/agents.ts";
export const AgentsModel = createModel(
  (api: ApiClient, account: ReadonlySignal<string | null | undefined>) => {
    const grants = signal<z.infer<typeof grantSchema>[]>([]),
      error = signal<string | null>(null),
      busy = signal(false),
      status = signal<"idle" | "loading" | "ready" | "error">("idle");
    let context = 0,
      reading = 0;
    let read: AbortController | null = null,
      write: AbortController | null = null;
    async function load() {
      if (!account.peek()) return false;
      const version = context,
        request = ++reading,
        controller = new AbortController();
      read?.abort();
      read = controller;
      const current = () =>
        version === context && request === reading && !controller.signal.aborted;
      status.value = "loading";
      error.value = null;
      try {
        const result = await api.call(listGrants, { signal: controller.signal });
        if (!current()) return false;
        grants.value = result.grants;
        status.value = "ready";
        return true;
      } catch (e) {
        if (current()) {
          error.value = errorMessage(e);
          status.value = "error";
        }
        return false;
      }
    }
    effect(() => {
      const identity = account.value;
      context++;
      reading++;
      read?.abort();
      write?.abort();
      grants.value = [];
      busy.value = false;
      error.value = null;
      status.value = "idle";
      if (identity) void load();
      return () => {
        context++;
        reading++;
        read?.abort();
        write?.abort();
      };
    });
    return {
      grants,
      error,
      busy,
      status,
      load,
      async revoke(id: string) {
        if (busy.peek() || !account.peek()) return false;
        const version = context,
          controller = new AbortController();
        write = controller;
        const current = () => version === context && !controller.signal.aborted;
        busy.value = true;
        error.value = null;
        try {
          await api.call(revokeGrant, { params: { id }, signal: controller.signal });
          if (!current()) return false;
          // Revocation is final even when the follow-up list cannot be refreshed.
          grants.value = grants.peek().filter((grant) => grant.id !== id);
          await load();
          return current();
        } catch (e) {
          if (current()) error.value = errorMessage(e);
          return false;
        } finally {
          if (current()) busy.value = false;
        }
      },
    };
  },
);
