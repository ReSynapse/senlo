import { signal } from "@preact/signals-core";
import { storageAdapter } from "@better-auth/expo/client";
import * as SecureStore from "expo-secure-store";
import type { NotionAuthorizationStore } from "../../../src/core/models/notion-connection.ts";
import { parseNotionReturn, type NotionReturn } from "../../../src/core/notion-connection.ts";
import { APP_SCHEME } from "./config";

export const NOTION_CALLBACK_URL = `${APP_SCHEME}://notion/callback`;
const storage = storageAdapter(SecureStore),
  prefix = "senlo.notion-authorization.v1.";
/** SecureStore retains the journal UUID only. Codes/nonces remain in memory. */
export const notionAuthorizationStore: NotionAuthorizationStore = {
  read: (key) => storage.getItem(prefix + key.replaceAll(":", "_")) || null,
  write: (key, value) => storage.setItem(prefix + key.replaceAll(":", "_"), value),
};
/** Only task operation UUIDs are retained, never task notes or provider tokens. */
export const notionTaskStore: NotionAuthorizationStore = {
  read: (key) => storage.getItem("senlo.notion-task.v1." + key.replaceAll(":", "_")) || null,
  write: (key, value) => storage.setItem("senlo.notion-task.v1." + key.replaceAll(":", "_"), value),
};
export const nativeNotionReturn = signal<{ payload: NotionReturn; owner: string | null } | null>(
  null,
);
export const nativeNotionFlowScope = signal<string | null>(null);
export function receiveNotionReturn(url: string, owner: string | null) {
  const value = parseNotionReturn(url, NOTION_CALLBACK_URL);
  if (!value) return false;
  nativeNotionReturn.value = { payload: value, owner };
  return true;
}
