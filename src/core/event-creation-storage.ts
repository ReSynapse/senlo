import { z } from "zod";
import type { EventCreationStore } from "./models/event-creation.ts";

/** Saved event recoveries per account and workspace. Defined here, not in the model, so
 * the session's sign-out cleanup does not load the event-creation model on every page. */
export const MAX_EVENT_CREATION_RECOVERIES = 32;

export interface EventCreationBrowserStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
export interface EventCreationAtomicStorage {
  getItem(key: string): string | null | undefined;
  setItem(key: string, value: string): void;
}
const PREFIX = "senlo.event-creations.v1.";
const scopeKey = (scope: string) =>
  PREFIX + Array.from(scope, (character) => character.codePointAt(0)!.toString(16)).join("_");
const idSchema = z.uuid();

/** Separate operation keys prevent another tab's request from replacing an
 * unknown save. Storage is resolved only when called, including denied access. */
export function createBrowserEventCreationStore(
  source: EventCreationBrowserStorage | (() => EventCreationBrowserStorage),
): EventCreationStore {
  const storage = () => (typeof source === "function" ? source() : source);
  const key = (scope: string, id: string) => scopeKey(scope) + "." + idSchema.parse(id);
  return {
    list(scope) {
      const target = storage(),
        base = scopeKey(scope) + ".",
        ids: string[] = [];
      for (let index = 0; index < target.length; index++) {
        const name = target.key(index);
        if (!name?.startsWith(base)) continue;
        ids.push(idSchema.parse(name.slice(base.length)));
        if (ids.length > MAX_EVENT_CREATION_RECOVERIES) throw new Error("Event recovery is full.");
      }
      return ids.sort();
    },
    read: (scope, id) => storage().getItem(key(scope, id)),
    write(scope, id, raw) {
      const target = storage(),
        name = key(scope, id),
        previous = target.getItem(name);
      if (previous !== null && previous !== raw)
        throw new Error("Event recovery cannot replace another saved request.");
      target.setItem(name, raw);
    },
    remove: (scope, id) => storage().removeItem(key(scope, id)),
    /** Sign-out: entries hold event titles, places, guests and source mail IDs. */
    clear() {
      const target = storage();
      for (let index = target.length - 1; index >= 0; index--) {
        const name = target.key(index);
        if (name?.startsWith(PREFIX)) target.removeItem(name);
      }
    },
  };
}

const entries = z
  .array(z.object({ id: z.uuid(), raw: z.string().max(32_768) }).strict())
  .max(MAX_EVENT_CREATION_RECOVERIES);

/** The pinned Expo adapter commits recoverable chunked writes. One synchronous
 * vector write contains both identity and payload; there is no index/data gap. */
export function createNativeEventCreationStore(
  storage: EventCreationAtomicStorage,
): EventCreationStore {
  // SecureStore cannot list keys, so written scopes are indexed for clear().
  const indexKey = PREFIX + "index";
  function indexed(): string[] {
    const raw = storage.getItem(indexKey);
    if (!raw) return [];
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value) || !value.every((name) => typeof name === "string"))
      throw new Error("Event recovery index is invalid.");
    return value.filter((name) => name.startsWith(PREFIX) && name !== indexKey);
  }
  function read(scope: string) {
    const raw = storage.getItem(scopeKey(scope));
    if (!raw) return [];
    const value = entries.parse(JSON.parse(raw));
    if (new Set(value.map((entry) => entry.id)).size !== value.length)
      throw new Error("Event recovery contains duplicate identities.");
    return value;
  }
  function write(scope: string, value: z.output<typeof entries>) {
    const checked = entries.parse(value),
      name = scopeKey(scope),
      names = indexed();
    if (!names.includes(name)) storage.setItem(indexKey, JSON.stringify([...names, name]));
    storage.setItem(name, JSON.stringify(checked));
  }
  return {
    list: (scope) => read(scope).map((entry) => entry.id),
    read: (scope, id) => read(scope).find((entry) => entry.id === id)?.raw ?? null,
    write(scope, id, raw) {
      const value = read(scope),
        existing = value.find((entry) => entry.id === id);
      if (existing && existing.raw !== raw)
        throw new Error("Event recovery cannot replace another saved request.");
      if (!existing) value.push({ id, raw });
      write(scope, value);
    },
    remove: (scope, id) =>
      write(
        scope,
        read(scope).filter((entry) => entry.id !== id),
      ),
    /** Sign-out and account deletion: every indexed scope on this device. */
    clear() {
      for (const name of indexed()) storage.setItem(name, "");
      storage.setItem(indexKey, "[]");
    },
  };
}
