import { storageAdapter } from "@better-auth/expo/client";
import * as SecureStore from "expo-secure-store";
import type { DraftRecoveryStore } from "../../../src/core/models/composer.ts";

// The pinned Expo adapter chunks large values and commits recoverable writes.
// Keys and contents stay in the device's secure store, never in URLs or logs.
const storage = storageAdapter(SecureStore);
const prefix = "senlo.composition.v1.",
  index = prefix + "index";
const name = (key: string) => prefix + key.replaceAll(":", "_");
function keys(): string[] {
  const raw = storage.getItem(index);
  if (!raw) return [];
  const value: unknown = JSON.parse(raw);
  if (
    !Array.isArray(value) ||
    !value.every((key) => typeof key === "string" && key.startsWith(prefix))
  )
    throw new Error("Invalid recovery index");
  return value;
}
export const draftRecovery: DraftRecoveryStore = {
  read: (key) => storage.getItem(name(key)) || null,
  write(key, value) {
    const keyName = name(key),
      current = keys();
    if (!current.includes(keyName)) storage.setItem(index, JSON.stringify([...current, keyName]));
    storage.setItem(keyName, value);
  },
  remove(key) {
    storage.setItem(name(key), "");
    storage.setItem(index, JSON.stringify(keys().filter((item) => item !== name(key))));
  },
  clear() {
    for (const key of keys()) storage.setItem(key, "");
    storage.setItem(index, "[]");
  },
};
