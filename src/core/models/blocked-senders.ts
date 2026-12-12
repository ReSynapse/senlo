import { createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import { listBlockedSenders, unblockSender, type BlockedSender } from "../contracts/mail-spam.ts";

/**
 * The workspace's blocked senders (Block sender, or Mark as spam on verified
 * mail) with Unblock for each. Each load belongs to one workspace context; a
 * reply for an earlier one is discarded.
 */
export const BlockedSendersModel = createModel(
  (api: ApiClient, context: ReadonlySignal<string | null | undefined>) => {
    const senders = signal<BlockedSender[]>([]),
      status = signal<"idle" | "loading" | "ready" | "error">("idle"),
      error = signal<string | null>(null),
      /** The block being removed. */
      busy = signal<string | null>(null),
      notice = signal("");
    let generation = 0,
      controller = new AbortController();
    const current = (version: number) => version === generation && !controller.signal.aborted;

    async function load(options: { quiet?: boolean } = {}) {
      if (!context.peek()) return false;
      const version = generation;
      if (!options.quiet) status.value = "loading";
      error.value = null;
      try {
        const result = await api.call(listBlockedSenders, { signal: controller.signal });
        if (!current(version)) return false;
        senders.value = result.senders;
        status.value = "ready";
        return true;
      } catch (caught) {
        if (current(version) && !options.quiet) {
          error.value = errorMessage(caught);
          status.value = "error";
        }
        return false;
      }
    }

    async function unblock(id: string) {
      const block = senders.peek().find((entry) => entry.id === id);
      if (!block || busy.peek()) return false;
      const version = generation;
      busy.value = id;
      error.value = null;
      notice.value = "";
      try {
        await api.call(unblockSender, { params: { id }, signal: controller.signal });
        if (!current(version)) return false;
        senders.value = senders.peek().filter((entry) => entry.id !== id);
        notice.value = `Unblocked ${block.sender}.`;
        return true;
      } catch (caught) {
        if (!current(version)) return false;
        // Already gone (another tab, or Not spam allowed them): the list catches up.
        if (caught instanceof ApiError && caught.status === 404) {
          senders.value = senders.peek().filter((entry) => entry.id !== id);
          notice.value = `${block.sender} is no longer blocked.`;
          return true;
        }
        error.value = errorMessage(caught);
        return false;
      } finally {
        if (version === generation) busy.value = null;
      }
    }

    effect(() => {
      const identity = context.value;
      generation++;
      controller.abort();
      controller = new AbortController();
      senders.value = [];
      status.value = "idle";
      busy.value = null;
      error.value = null;
      notice.value = "";
      if (identity) void load();
      return () => {
        generation++;
        controller.abort();
      };
    });

    return { senders, status, error, busy, notice, load, unblock };
  },
);
export type BlockedSendersModel = InstanceType<typeof BlockedSendersModel>;
