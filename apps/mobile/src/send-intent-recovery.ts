import { storageAdapter } from "@better-auth/expo/client";
import * as SecureStore from "expo-secure-store";
import type { SendIntentRecoveryStore } from "../../../src/core/models/send-intents.ts";

const storage = storageAdapter(SecureStore);
const prefix = "senlo.send-intents.v1.",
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
    throw new Error("Invalid send intent index");
  return value;
}
/** Intent IDs and draft revisions have an independent encrypted namespace. */
export const sendIntentRecovery: SendIntentRecoveryStore = {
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
