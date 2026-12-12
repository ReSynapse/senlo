import {
  batch,
  computed,
  createModel,
  effect,
  signal,
  type ReadonlySignal,
} from "@preact/signals-core";
import { z } from "zod";
import { ApiError, type ApiClient } from "../api/client.ts";
import * as c from "../contracts/event-creations.ts";
import { MAX_EVENT_CREATION_RECOVERIES } from "../event-creation-storage.ts";

export { MAX_EVENT_CREATION_RECOVERIES };
export interface EventCreationContext {
  storageKey: string;
  authorityKey: string;
}
export interface EventCreationStore {
  list(scope: string): string[];
  read(scope: string, id: string): string | null;
  write(scope: string, id: string, raw: string): void;
  remove(scope: string, id: string): void;
  /** Drop every account's entries on this device; called after sign-out. */
  clear?(): void;
}
export interface EventCreationRecord {
  id: string;
  input: z.output<typeof c.eventCreationInput>;
  state: "checking" | "unknown" | "missing" | "created" | "cancelled" | "error";
  result: c.EventCreationResult | null;
  error: string | null;
}
const saved = z.object({ id: z.uuid(), input: c.eventCreationInput }).strict();
class RecoveryError extends Error {}
function immutable<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}
const failure = (caught: unknown) =>
  caught instanceof RecoveryError || caught instanceof ApiError
    ? caught.message
    : "Could not check this event. Its details are kept; try again.";
const encoded = (row: Pick<EventCreationRecord, "id" | "input">) =>
  JSON.stringify({ id: row.id, input: row.input });

/** Each pending operation has its own durable identity. Mount and authority
 * changes perform reads only; retry and cancellation remain explicit actions. */
export const EventCreationModel = createModel(
  (
    api: ApiClient,
    context: ReadonlySignal<EventCreationContext | null>,
    store: EventCreationStore,
    newId: () => string,
  ) => {
    const records = signal<EventCreationRecord[]>([]),
      busy = signal(false),
      status = signal<"idle" | "loading" | "ready" | "error">("idle"),
      error = signal<string | null>(null);
    const scope = computed(() => (context.value ? JSON.stringify(context.value) : ""));
    let generation = 0,
      closed = false,
      activeScope = "",
      activeStorage = "",
      controller = new AbortController();
    const fresh = new Set<string>();
    const current = (version: number) =>
      !closed &&
      version === generation &&
      !controller.signal.aborted &&
      Boolean(activeScope) &&
      scope.peek() === activeScope;
    const rowFor = (id: string) => records.peek().find((row) => row.id === id);
    const update = (id: string, fields: Partial<EventCreationRecord>) => {
      records.value = records
        .peek()
        .map((row) => (row.id === id ? immutable({ ...row, ...fields }) : row));
    };
    function retained(row: EventCreationRecord) {
      const raw = store.read(activeStorage, row.id);
      // A confirmed receipt already released its stored copy; only memory shows it.
      if (raw === null && row.result) return;
      if (raw !== encoded(row))
        throw new RecoveryError("These events changed in another tab. Check them again.");
    }
    /** Once the server confirms the outcome there is nothing left to recover, so
     * the event details leave device storage. A failed removal stays dismissible. */
    function release(id: string) {
      try {
        store.remove(activeStorage, id);
      } catch {
        // Dismiss retries the removal.
      }
    }
    function accept(value: c.EventCreationResult, row: EventCreationRecord, version: number) {
      if (!current(version)) return false;
      retained(row);
      if (!current(version)) return false;
      if (
        value.creation.id !== row.id ||
        JSON.stringify(value.creation.input) !== JSON.stringify(row.input) ||
        (value.creation.state === "cancelled" && value.event !== null) ||
        (value.creation.state === "created" &&
          value.event !== null &&
          value.event.id !== value.creation.eventId) ||
        (row.result && JSON.stringify(row.result.creation) !== JSON.stringify(value.creation))
      )
        throw new RecoveryError("The saved event does not match these details. Check it again.");
      update(row.id, {
        state: value.creation.state,
        result: immutable(value),
        error: null,
      });
      fresh.delete(row.id);
      release(row.id);
      return true;
    }
    async function read(row: EventCreationRecord, version: number) {
      if (!current(version)) return false;
      retained(row);
      if (!current(version)) return false;
      update(row.id, { state: "checking", error: null });
      fresh.delete(row.id);
      try {
        const result = await api.call(c.getEventCreation, {
          params: { id: row.id },
          signal: controller.signal,
        });
        return accept(result, row, version);
      } catch (caught) {
        if (!current(version)) return false;
        if (caught instanceof ApiError && caught.status === 404 && !row.result) {
          retained(row);
          if (!current(version)) return false;
          update(row.id, { state: "missing", result: null, error: null });
          return true;
        }
        const message = failure(caught);
        update(row.id, { state: "error", error: message });
        error.value = message;
        return false;
      }
    }
    async function refresh() {
      if (closed || busy.peek() || !activeScope || !current(generation)) return false;
      const version = generation,
        storage = activeStorage;
      busy.value = true;
      status.value = "loading";
      error.value = null;
      fresh.clear();
      try {
        const ids = store.list(storage);
        if (!current(version)) return false;
        if (
          ids.length > MAX_EVENT_CREATION_RECOVERIES ||
          new Set(ids).size !== ids.length ||
          ids.some((id) => !z.uuid().safeParse(id).success)
        )
          throw new RecoveryError(
            "Too many events are waiting to be checked. Check or dismiss one first.",
          );
        const loaded: EventCreationRecord[] = [];
        for (const id of ids) {
          const raw = store.read(storage, id);
          if (!current(version)) return false;
          if (!raw)
            throw new RecoveryError(
              "This browser lost part of an unsaved event. Nothing new was saved.",
            );
          const parsed = saved.safeParse(JSON.parse(raw));
          if (!parsed.success || parsed.data.id !== id || JSON.stringify(parsed.data) !== raw)
            throw new RecoveryError(
              "This browser lost part of an unsaved event. Nothing new was saved.",
            );
          loaded.push(
            immutable<EventCreationRecord>({
              ...parsed.data,
              state: "checking",
              result: null,
              error: null,
            }),
          );
        }
        if (!current(version)) return false;
        records.value = loaded;
        let complete = true;
        for (const row of loaded) {
          if (!current(version)) return false;
          if (!(await read(row, version))) complete = false;
        }
        if (!current(version)) return false;
        status.value = "ready";
        return complete;
      } catch (caught) {
        if (current(version)) {
          records.value = [];
          status.value = "error";
          error.value =
            caught instanceof RecoveryError
              ? caught.message
              : "Could not read the events waiting to be checked. Nothing new was saved.";
        }
        return false;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    effect(() => {
      const next = scope.value,
        storage = context.peek()?.storageKey ?? "";
      generation++;
      controller.abort();
      controller = new AbortController();
      activeScope = next;
      activeStorage = storage;
      fresh.clear();
      batch(() => {
        records.value = [];
        busy.value = false;
        error.value = null;
        status.value = "idle";
      });
      if (next) void refresh();
    });
    effect(() => () => {
      closed = true;
      generation++;
      controller.abort();
      fresh.clear();
      batch(() => {
        records.value = [];
        busy.value = false;
        error.value = null;
        status.value = "idle";
      });
    });
    async function mutate(id: string, cancel: boolean) {
      const row = rowFor(id),
        version = generation;
      if (!current(version) || status.peek() !== "ready" || busy.peek() || !row) return false;
      if (row.state === "created") return true;
      if (row.state === "cancelled") return cancel;
      if (!cancel && row.state !== "missing" && !fresh.has(id)) {
        error.value = "Check this event before trying again.";
        return false;
      }
      busy.value = true;
      error.value = null;
      fresh.delete(id);
      try {
        retained(row);
        if (!current(version)) return false;
        update(id, { state: "unknown", error: null });
        const result = cancel
          ? await api.call(c.cancelEventCreation, {
              params: { id },
              body: row.input,
              signal: controller.signal,
            })
          : await api.call(c.putEventCreation, {
              params: { id },
              body: row.input,
              signal: controller.signal,
            });
        if (!accept(result, row, version)) return false;
        return cancel || result.creation.state === "created";
      } catch (caught) {
        if (current(version)) {
          const message = failure(caught);
          update(id, { state: "unknown", error: message });
          error.value = message;
        }
        return false;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    return {
      records,
      busy,
      status,
      error,
      captureScope() {
        const version = generation;
        return () => current(version);
      },
      begin(input: z.input<typeof c.eventCreationInput>) {
        if (!current(generation) || status.peek() !== "ready" || busy.peek()) return null;
        const version = generation,
          storage = activeStorage;
        error.value = null;
        try {
          if (records.peek().some((row) => !["created", "cancelled"].includes(row.state)))
            throw new RecoveryError("Check the event above before saving another.");
          const ids = store.list(storage);
          if (!current(version)) return null;
          if (
            ids.length > MAX_EVENT_CREATION_RECOVERIES ||
            new Set(ids).size !== ids.length ||
            ids.some((id) => !z.uuid().safeParse(id).success || !rowFor(id))
          )
            throw new RecoveryError(
              "These events changed in another tab. Check them before continuing.",
            );
          if (ids.length >= MAX_EVENT_CREATION_RECOVERIES)
            throw new RecoveryError("Dismiss the checked events above before saving another.");
          const value = saved.parse({ id: newId(), input }),
            raw = JSON.stringify(value);
          if (!current(version)) return null;
          if (ids.includes(value.id) || store.read(storage, value.id) !== null)
            throw new RecoveryError("Could not start saving this event. Try again.");
          if (!current(version)) return null;
          store.write(storage, value.id, raw);
          if (!current(version)) return null;
          if (store.read(storage, value.id) !== raw)
            throw new RecoveryError(
              "Could not keep a copy of this event in the browser. Nothing was saved.",
            );
          if (!current(version)) return null;
          fresh.add(value.id);
          records.value = [
            ...records.peek(),
            immutable({
              ...value,
              state: "unknown",
              result: null,
              error: null,
            } as EventCreationRecord),
          ];
          return value.id;
        } catch (caught) {
          if (!current(version)) return null;
          error.value =
            caught instanceof RecoveryError
              ? caught.message
              : "Could not keep a copy of this event in the browser. Nothing was saved.";
          return null;
        }
      },
      send: (id: string) => mutate(id, false),
      cancel: (id: string) => mutate(id, true),
      async check(id: string) {
        const row = rowFor(id),
          version = generation;
        if (!current(version) || status.peek() !== "ready" || busy.peek() || !row) return false;
        busy.value = true;
        error.value = null;
        try {
          return await read(row, version);
        } catch (caught) {
          if (current(version)) error.value = failure(caught);
          return false;
        } finally {
          if (current(version)) busy.value = false;
        }
      },
      dismiss(id: string) {
        const row = rowFor(id),
          version = generation,
          storage = activeStorage;
        if (
          !current(generation) ||
          status.peek() !== "ready" ||
          busy.peek() ||
          !row ||
          !["created", "cancelled"].includes(row.state)
        )
          return false;
        try {
          const raw = store.read(storage, id);
          if (!current(version)) return false;
          if (raw !== null && raw !== encoded(row))
            throw new RecoveryError("These events changed in another tab. Check them again.");
          if (raw !== null) store.remove(storage, id);
          if (!current(version)) return false;
          if (store.read(storage, id) !== null)
            throw new RecoveryError("Could not dismiss this. Try again.");
          if (!current(version)) return false;
          records.value = records.peek().filter((item) => item.id !== id);
          fresh.delete(id);
          error.value = null;
          return true;
        } catch (caught) {
          if (!current(version)) return false;
          error.value =
            caught instanceof RecoveryError ? caught.message : "Could not dismiss this.";
          return false;
        }
      },
      refresh,
    };
  },
);
export type EventCreationModel = InstanceType<typeof EventCreationModel>;
