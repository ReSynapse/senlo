import { batch, createModel, effect, signal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import { getDataExport, type DataExport } from "../contracts/data-export.ts";
import type { SessionModel } from "./session.ts";

/** File name for a downloaded export, e.g. `resynapse-mail-data-2026-10-31.json`. */
export function dataExportFileName(document: Pick<DataExport, "exportedAt">) {
  return `resynapse-mail-data-${document.exportedAt.slice(0, 10)}.json`;
}

/** "Download your data": one request, one document, handed to the platform to
 * save. A protected account approves the exact request with its action proof. */
export const DataExportModel = createModel((api: ApiClient, session: SessionModel) => {
  const busy = signal(false),
    error = signal<string | null>(null),
    saved = signal(false);
  let generation = 0,
    controller: AbortController | null = null;
  function reset() {
    generation++;
    controller?.abort();
    controller = null;
    batch(() => {
      busy.value = false;
      error.value = null;
      saved.value = false;
    });
  }
  let identity: string | null | undefined;
  effect(() => {
    const account = session.user.value?.id ?? null;
    if (account !== identity) {
      identity = account;
      reset();
    }
  });
  effect(() => () => reset());

  return {
    busy,
    error,
    saved,
    /** Resolves the document for this account, or null when cancelled/failed. */
    async download(save: (document: DataExport) => void) {
      if (busy.peek() || !session.user.peek()) return false;
      const version = ++generation,
        request = new AbortController();
      controller = request;
      batch(() => {
        busy.value = true;
        error.value = null;
        saved.value = false;
      });
      const current = () => version === generation && !request.signal.aborted;
      try {
        const document = await api.call(getDataExport, { signal: request.signal });
        if (!current()) return false;
        save(document);
        saved.value = true;
        return true;
      } catch (caught) {
        if (current()) error.value = errorMessage(caught);
        return false;
      } finally {
        if (current()) {
          busy.value = false;
          controller = null;
        }
      }
    },
    reset,
  };
});
export type DataExportModel = InstanceType<typeof DataExportModel>;
