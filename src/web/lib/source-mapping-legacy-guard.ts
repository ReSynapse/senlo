/** A standard-folder action cannot bypass a held custom publication request. */
import { ApiError } from "../../core/api/client.ts";
import type { SourceTransferLegacyGuard } from "../../core/models/source-transfer.ts";
import { createBrowserImportMappingDraftStorage } from "./import-mapping-draft.ts";
export function browserSourceMappingLegacyGuard(
  scope: () => string | null,
): SourceTransferLegacyGuard {
  return {
    async beforeLegacyPublish(sourceId, options) {
      const owner = scope();
      if (!owner || options.signal.aborted || !options.isCurrent())
        throw Object.assign(new Error("Import context changed."), { name: "AbortError" });
      try {
        const storage = await createBrowserImportMappingDraftStorage({ signal: options.signal });
        try {
          const reference = await storage.publications.readReference(owner, sourceId);
          if (scope() !== owner || options.signal.aborted || !options.isCurrent())
            throw Object.assign(new Error("Import context changed."), { name: "AbortError" });
          if (reference !== null)
            throw new ApiError(
              409,
              "mapped_publication_recovery_required",
              "This source has a saved custom import request. Open custom mapping review and recover that exact request before using standard folder import.",
            );
        } finally {
          await storage.close();
        }
      } catch (caught) {
        if (caught instanceof ApiError || (caught instanceof Error && caught.name === "AbortError"))
          throw caught;
        throw new ApiError(
          409,
          "mapping_recovery_unavailable",
          "Private custom import recovery could not be checked. Restore storage before using standard folder import.",
        );
      }
    },
  };
}
