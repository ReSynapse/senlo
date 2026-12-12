import { createBrowserEventCreationStore } from "../../core/event-creation-storage.ts";
export { createBrowserEventCreationStore } from "../../core/event-creation-storage.ts";

/** Resolve storage at use time so denied access becomes a recoverable model error. */
export const browserEventCreationStore = createBrowserEventCreationStore(() => localStorage);
