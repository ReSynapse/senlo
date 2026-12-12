import type { NotionAuthorizationStore } from "../../core/models/notion-connection.ts";

/** Task UUIDs only. Selected notes and authorization material are not stored. */
export const notionTaskStore: NotionAuthorizationStore = {
  read: (key) => sessionStorage.getItem(`senlo.notion-task.v1.${key}`),
  write: (key, value) => sessionStorage.setItem(`senlo.notion-task.v1.${key}`, value),
};
