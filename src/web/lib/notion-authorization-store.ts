import type { NotionAuthorizationStore } from "../../core/models/notion-connection.ts";
const prefix = "senlo:notion-authorization:v1:";
/** Scoped journal UUID only. OAuth codes, state nonces and tokens stay out. */
export const notionAuthorizationStore: NotionAuthorizationStore = {
  read: (key) => sessionStorage.getItem(prefix + key),
  write: (key, value) => sessionStorage.setItem(prefix + key, value),
};
