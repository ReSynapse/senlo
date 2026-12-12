/** Explicitly invoked restore port for an already fully preflighted v2 plan.
 * One source entry and one object/chunk are live at a time. Caller owns plan
 * disposal/context cancellation and retains the job ID for explicit resume. */
import type { ApiClient } from "./api/client.ts";
import { ApiError } from "./api/client.ts";
import { encodeArchiveJson } from "./archive-json.ts";
import { PORTABLE_V2_LIMITS, type ArchiveV2Role } from "./contracts/mail-archive-v2.ts";
import {
  createMailImport,
  registerImportEntries,
  completeMailImport,
} from "./contracts/mail-transfer.ts";
import {
  reserveImportObject,
  uploadImportObjectChunk,
  sealImportObject,
  publishImportSnapshot,
} from "./contracts/mail-import-v2.ts";
import type { parseArchiveV2 } from "./portable-v2-reader.ts";
type Plan = Awaited<ReturnType<typeof parseArchiveV2>>;
function refused(message: string): never {
  throw new ApiError(409, "import_resume_required", message);
}
export async function restorePortableV2Archive(
  api: ApiClient,
  options: {
    plan: Plan;
    mailboxId: string;
    jobId: string;
    name: string;
    signal?: AbortSignal;
    progress?: (message: string) => void;
  },
) {
  const root = options.plan.root,
    signal = options.signal;
  function current() {
    if (signal?.aborted)
      throw Object.assign(
        new Error("Import cancelled. Its journal is retained for review and explicit resume."),
        { name: "AbortError" },
      );
    // A disposed/context-fenced plan cannot keep using source credentials.
    void options.plan.root;
  }
  current();
  let { job } = await api.call(createMailImport, {
    body: {
      id: options.jobId,
      mailboxId: options.mailboxId,
      name: options.name,
      source: "portable",
      expectedCount: root.totalCount,
      metadata: new TextDecoder().decode(
        encodeArchiveJson(
          { format: "senlo-portable-import-v2", root },
          PORTABLE_V2_LIMITS.jobMetadataBytes,
        ),
      ),
    },
    signal,
  });
  if (job.id !== options.jobId || job.mailboxId !== options.mailboxId)
    refused("Import destination changed. Review its journal before resuming.");
  if (job.state === "active") {
    let cursor: string | undefined,
      processed = 0;
    do {
      current();
      const page = await options.plan.page(cursor, 10);
      for (const preview of page.entries) {
        current();
        processed++;
        options.progress?.("Restoring message " + processed + " of " + root.totalCount + "…");
        const descriptor = await options.plan.descriptor(preview.ordinal),
          header = await options.plan.object(preview.ordinal, "descriptor");
        const registered = await api.call(registerImportEntries, {
          params: { id: job.id },
          body: {
            entries: [
              {
                sourceKey: preview.sourceKey,
                filename: "message-" + preview.ordinal + ".eml",
                sha256: descriptor.eml.sha256,
                size: descriptor.eml.size,
                metadata: new TextDecoder().decode(
                  encodeArchiveJson(
                    {
                      format: "senlo-portable-message-v2",
                      ordinal: preview.ordinal,
                      id: preview.id,
                      fingerprint: preview.fingerprint,
                      logicalBytes: preview.logicalBytes,
                      descriptor: { size: header.size, sha256: header.sha256 },
                    },
                    PORTABLE_V2_LIMITS.indexRecordBytes,
                  ),
                ),
                folder: descriptor.message.folder,
                originFolder: descriptor.message.originFolder,
                receivedAt: preview.receivedAt,
                unread: descriptor.message.unread,
                starred: descriptor.message.starred,
                labels: [],
              },
            ],
          },
          signal,
        });
        const entry = registered.entries[0];
        if (registered.entries.length !== 1 || !entry || entry.sourceKey !== preview.sourceKey)
          refused("Import registration was not confirmed. Resume the same journal.");
        if (entry.state === "rejected")
          refused("A rejected source entry needs review before this journal can complete.");
        if (entry.state === "imported" || entry.state === "duplicate") continue;
        const params = { id: job.id, entryId: entry.id };
        if (entry.state !== "importing") {
          async function stage(role: ArchiveV2Role, id: string | null = null) {
            current();
            const declaration = await options.plan.object(preview.ordinal, role, id);
            let { object } = await api.call(reserveImportObject, {
              params,
              body: {
                role,
                sourceId: id,
                size: declaration.size,
                sha256: declaration.sha256,
                chunks: declaration.chunks,
              },
              signal,
            });
            if (object.state === "ready") return;
            let index = 0;
            for await (const bytes of options.plan.objectBytes(preview.ordinal, role, id)) {
              current();
              index++;
              if (!object.receivedChunks.includes(index)) {
                ({ object } = await api.call(uploadImportObjectChunk, {
                  params: { ...params, objectId: object.id, index },
                  body: new Uint8Array(bytes),
                  signal,
                }));
                if (!object.receivedChunks.includes(index))
                  refused("A chunk was not confirmed. Resume the same journal.");
              }
            }
            ({ object } = await api.call(sealImportObject, {
              params: { ...params, objectId: object.id },
              signal,
            }));
            if (object.state !== "ready")
              refused("An object is still preparing. Review and resume the same journal.");
          }
          await stage("descriptor");
          await stage("attachment-index");
          if (descriptor.sourceEvidence) {
            await stage("evidence");
            await stage("source-metadata");
          }
          await stage("mime");
          for (const file of descriptor.attachments) {
            await stage("attachment-metadata", file.id);
            await stage("attachment", file.id);
          }
        }
        let committed = false;
        for (
          let request = 0;
          request < Math.ceil(descriptor.attachments.length / 2) + 3;
          request++
        ) {
          current();
          const receipt = await api.call(publishImportSnapshot, { params, signal });
          if (
            receipt.entryId !== entry.id ||
            receipt.totalAttachments !== descriptor.attachments.length
          )
            refused("Publication progress changed. Review its journal.");
          if (receipt.state !== "preparing") {
            if (!receipt.mailId) refused("Publication was not confirmed. Resume the same journal.");
            committed = true;
            break;
          }
        }
        if (!committed) refused("Publication is still preparing. Resume the same journal.");
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    if (processed !== root.totalCount)
      refused("The reviewed source plan changed. Keep its journal for review.");
  }
  for (
    let page = 0;
    job.state !== "complete" && page < Math.ceil(root.totalCount / 10) + 2;
    page++
  ) {
    current();
    options.progress?.("Reconciling the complete import and reply links…");
    const result = await api.call(completeMailImport, { params: { id: job.id }, signal });
    job = result.job;
    if (job.id !== options.jobId || job.mailboxId !== options.mailboxId)
      refused("Import destination changed. Review its journal.");
    if (job.state === "complete" && !result.reconciled)
      refused("Import completion could not be reconciled.");
  }
  if (job.state !== "complete")
    refused("Final reconciliation is still running. Resume the same journal.");
  current();
  return { job };
}
