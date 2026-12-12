import type { NotionFieldMapping, NotionTaskSnapshot } from "../core/contracts/notion-types.ts";

/** Private frozen request context. No credential belongs in a task payload. */
export interface NotionStoredTaskPayload {
  snapshot: NotionTaskSnapshot;
  fields: NotionFieldMapping;
  schemaHash: string;
}
