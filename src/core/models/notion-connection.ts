import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { z } from "zod";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import * as c from "../contracts/notion.ts";
import type { NotionAuthorization } from "../contracts/notion-types.ts";
import { notionReturnSchema, type NotionReturn } from "../notion-connection.ts";

export interface NotionAuthorizationStore {
  read(key: string): string | null;
  write(key: string, value: string): void;
}
export interface NotionConnectionContext {
  storageKey: string;
  /** Includes session revision/role so stale work is cancelled independently
   * of the stable per-user/workspace storage namespace. */
  authorityKey: string;
}
type Settings = z.output<typeof c.getNotionSettings.response>;
class NotionConnectionClientError extends Error {}
const clientError = (caught: unknown) =>
  caught instanceof NotionConnectionClientError ? caught.message : errorMessage(caught);
const savedSchema = z.object({ id: z.uuid() }).strict();

/** Loads/reconciles with reads only. A callback is submitted once, after its
 * identity is retained locally; uncertainty never repeats the code exchange. */
export const NotionConnectionModel = createModel(
  (
    api: ApiClient,
    context: ReadonlySignal<NotionConnectionContext | null>,
    store: NotionAuthorizationStore,
    newId: () => string,
    channel: "web" | "native",
  ) => {
    const settings = signal<Settings | null>(null),
      authorization = signal<NotionAuthorization | null>(null);
    const status = signal<"idle" | "loading" | "ready" | "error">("idle");
    const busy = signal(false),
      stale = signal(false),
      error = signal<string | null>(null),
      notice = signal("");
    let generation = 0,
      controller = new AbortController();
    const seenCallbacks = new Set<string>();
    const current = (version: number) =>
      version === generation && !controller.signal.aborted && Boolean(context.peek());
    const canManage = computed(
      () =>
        Boolean(context.value) &&
        status.value === "ready" &&
        Boolean(settings.value?.canManage) &&
        !busy.value &&
        !stale.value,
    );
    const canConnect = computed(
      () =>
        canManage.value &&
        Boolean(settings.value?.available) &&
        settings.value?.mode !== "captured" &&
        settings.value?.authorization?.state !== "exchanging",
    );
    function retained(id: string) {
      const key = context.peek();
      if (!key)
        throw new NotionConnectionClientError(
          "Choose the current workspace before connecting Notion.",
        );
      const value = JSON.stringify(savedSchema.parse({ id }));
      try {
        store.write(key.storageKey, value);
        if (store.read(key.storageKey) !== value)
          throw new NotionConnectionClientError("Storage write was not retained.");
      } catch {
        throw new NotionConnectionClientError(
          "Authorization recovery could not be saved. No new Notion request was started.",
        );
      }
    }
    async function readReceipt(id: string, version: number) {
      if (!current(version)) return false;
      const result = await api.call(c.getNotionConnectionAttempt, {
        params: { id },
        signal: controller.signal,
      });
      if (!current(version)) return false;
      if (result.authorization.id !== id)
        throw new NotionConnectionClientError("Authorization receipt did not match the request.");
      authorization.value = result.authorization;
      return true;
    }
    async function load(version: number) {
      if (!current(version)) return false;
      const result = await api.call(c.getNotionSettings, { signal: controller.signal });
      if (!current(version)) return false;
      settings.value = result;
      authorization.value = result.authorization;
      status.value = "ready";
      stale.value = false;
      if (result.canManage) {
        let id: string | null = null;
        try {
          const raw = store.read(context.peek()!.storageKey);
          if (raw && raw.length > 256)
            throw new NotionConnectionClientError("Invalid authorization identity.");
          id = raw ? savedSchema.parse(JSON.parse(raw)).id : null;
        } catch {
          if (current(version))
            error.value =
              "Saved authorization status could not be read. Refresh status or start a new connection.";
        }
        if (id && id !== result.authorization?.id) {
          try {
            await readReceipt(id, version);
          } catch (caught) {
            if (!current(version)) return false;
            if (!(caught instanceof ApiError && caught.status === 404)) throw caught;
            notice.value =
              "No authorization journal exists for the saved request. You can start a new connection.";
          }
        }
      }
      return current(version);
    }
    async function refresh() {
      if (!context.peek() || busy.peek()) return false;
      const version = generation;
      busy.value = true;
      error.value = null;
      if (!settings.peek()) status.value = "loading";
      try {
        return await load(version);
      } catch (caught) {
        if (current(version)) {
          error.value = clientError(caught);
          status.value = "error";
          stale.value = true;
        }
        return false;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    async function connect(): Promise<string | null> {
      if (!canConnect.peek()) return null;
      const version = generation,
        id = newId();
      busy.value = true;
      error.value = null;
      notice.value = "";
      try {
        retained(id);
        if (!current(version)) return null;
        const result = await api.call(c.beginNotionConnection, {
          body: { id, channel },
          signal: controller.signal,
        });
        if (!current(version)) return null;
        if (result.id !== id)
          throw new NotionConnectionClientError(
            "Authorization response did not match the request.",
          );
        return result.authorizeUrl;
      } catch (caught) {
        if (!current(version)) return null;
        error.value = clientError(caught);
        try {
          await readReceipt(id, version);
        } catch {
          /* A read, never a second authorization POST. */
        }
        if (current(version)) stale.value = true;
        return null;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    async function complete(input: NotionReturn) {
      if (!canManage.peek()) return false;
      const parsed = notionReturnSchema.safeParse(input);
      if (!parsed.success) {
        error.value = "This Notion return link is invalid. Start the connection again.";
        return false;
      }
      if ("error" in parsed.data) {
        notice.value = "Notion authorization was not approved. You can start a new connection.";
        return false;
      }
      const key = `${parsed.data.id}:${parsed.data.state}`;
      if (seenCallbacks.has(key)) return false;
      const version = generation,
        body = parsed.data;
      busy.value = true;
      error.value = null;
      notice.value = "";
      let dispatched = false;
      try {
        const raw = store.read(context.peek()!.storageKey);
        if (!raw || raw.length > 256 || savedSchema.parse(JSON.parse(raw)).id !== body.id)
          throw new NotionConnectionClientError(
            "This device has no matching authorization request. Refresh status or start a new connection.",
          );
        retained(body.id);
        if (!current(version)) return false;
        const prior = await api.call(c.getNotionConnectionAttempt, {
          params: { id: body.id },
          signal: controller.signal,
        });
        if (!current(version)) return false;
        if (prior.authorization.id !== body.id)
          throw new NotionConnectionClientError("Authorization receipt did not match the request.");
        authorization.value = prior.authorization;
        if (prior.authorization.state !== "pending") {
          notice.value = "Authorization status recovered without exchanging the code again.";
          try {
            await load(version);
          } catch (caught) {
            if (current(version)) {
              stale.value = true;
              error.value = clientError(caught);
            }
          }
          if (current(version)) authorization.value = prior.authorization;
          return current(version) && prior.authorization.state === "complete";
        }
        seenCallbacks.add(key);
        dispatched = true;
        const result = await api.call(c.completeNotionConnection, {
          body,
          signal: controller.signal,
        });
        if (!current(version)) return false;
        if (result.authorization.id !== body.id)
          throw new NotionConnectionClientError("Authorization receipt did not match the request.");
        authorization.value = result.authorization;
        const accepted = result.authorization.state === "complete";
        notice.value = accepted
          ? "Notion authorized. Choose a task destination before creating tasks."
          : "Authorization status is retained. Refresh it before deciding whether to start a new connection.";
        try {
          await load(version);
        } catch (caught) {
          if (current(version)) {
            stale.value = true;
            error.value = clientError(caught);
          }
        }
        if (current(version)) authorization.value = result.authorization;
        return current(version) && accepted;
      } catch (caught) {
        if (!current(version)) return false;
        error.value = clientError(caught);
        if (dispatched) {
          try {
            await readReceipt(body.id, version);
          } catch {
            /* Keep the retained identity; never re-exchange. */
          }
        }
        if (current(version)) stale.value = true;
        return false;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    async function disconnect() {
      const row = settings.peek()?.connection;
      if (!canManage.peek() || !row) return false;
      const version = generation;
      busy.value = true;
      error.value = null;
      try {
        const result = await api.call(c.disconnectNotionConnection, {
          body: { id: row.id, revision: row.revision },
          signal: controller.signal,
        });
        if (!current(version)) return false;
        settings.value = {
          ...settings.peek()!,
          connection: result.connection,
          mapping: settings.peek()!.mapping
            ? { ...settings.peek()!.mapping!, enabled: false }
            : null,
        };
        notice.value = "Notion disconnected from this workspace. Existing tasks remain in Notion.";
        try {
          await load(version);
        } catch (caught) {
          if (current(version)) {
            stale.value = true;
            error.value = clientError(caught);
          }
        }
        return current(version);
      } catch (caught) {
        if (current(version)) {
          stale.value = true;
          error.value = clientError(caught);
        }
        return false;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    effect(() => {
      const key = context.value;
      generation++;
      controller.abort();
      controller = new AbortController();
      seenCallbacks.clear();
      settings.value = null;
      authorization.value = null;
      status.value = "idle";
      busy.value = false;
      stale.value = false;
      error.value = null;
      notice.value = "";
      if (key) void refresh();
      return () => {
        generation++;
        controller.abort();
      };
    });
    return {
      settings,
      authorization,
      status,
      busy,
      stale,
      error,
      notice,
      canManage,
      canConnect,
      refresh,
      connect,
      complete,
      disconnect,
    };
  },
);
export type NotionConnectionModel = InstanceType<typeof NotionConnectionModel>;
