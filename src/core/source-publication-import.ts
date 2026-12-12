/** Explicit publication of an already verified source plan. One message/object
 * is live; this adapter never sends mail or dispatches automatic integrations. */
import { ApiError, type ApiClient } from "./api/client.ts";
import { archiveSha256, ARCHIVE_CHUNK_BYTES } from "./archive-hash.ts";
import { encodeArchiveMetadata } from "./archive-metadata.ts";
import { prepareArchiveV2Metadata } from "./portable-v2-metadata.ts";
import { sourceSnapshotInput, sourceSpam } from "./source-publication-snapshot.ts";
import type { SourceArchivePlan } from "./mail-source-plan.ts";
import { SOURCE_PLAN_LIMITS } from "./mail-source-record.ts";
import { readSourceImport, sourceImportRoot } from "./contracts/mail-source-import.ts";
import { listSourceItems } from "./contracts/mail-source-items.ts";
import * as c from "./contracts/mail-source-publication.ts";
import * as objects from "./contracts/mail-import-v2.ts";
import {
  sourceFolderMapping,
  sourceFolderMappingHash,
  type SourceFolderMapping,
} from "./source-folder-mapping.ts";
import type { ArchiveV2ByteSource } from "./portable-v2-writer.ts";
function refused(): never {
  throw new ApiError(
    409,
    "source_publication_resume_required",
    "Source publication was not confirmed. Review and explicitly resume the same journal.",
  );
}
const fingerprint = (value: unknown) => archiveSha256(encodeArchiveMetadata(value, 16384));
export async function publishSourcePlan(
  api: ApiClient,
  options: {
    plan: SourceArchivePlan;
    jobId: string;
    mailboxId: string;
    folderMapping?: SourceFolderMapping;
    signal?: AbortSignal;
    progress?: (message: string) => void;
  },
) {
  const { plan, jobId, mailboxId, signal, progress } = options,
    root = sourceImportRoot.parse(plan.summary),
    intent = fingerprint(root),
    mapping =
      options.folderMapping === undefined
        ? undefined
        : sourceFolderMapping.parse(options.folderMapping),
    mappingHash = sourceFolderMappingHash(mapping);
  function current() {
    if (signal?.aborted)
      throw Object.assign(
        new Error("Source publication stopped. The journal remains available for explicit resume."),
        { name: "AbortError" },
      );
    if (
      fingerprint(plan.summary) !== intent ||
      sourceFolderMappingHash(options.folderMapping) !== mappingHash
    )
      refused();
  }
  current();
  const { job } = await api.call(readSourceImport, { params: { id: jobId }, signal });
  current();
  if (
    job.id !== jobId ||
    job.mailboxId !== mailboxId ||
    job.items.state !== "verified" ||
    fingerprint(job.root) !== intent ||
    sourceFolderMappingHash(job.folderMapping) !== mappingHash
  )
    refused();
  let { publication } = await api.call(c.beginSourcePublication, { params: { id: jobId }, signal });
  function destination() {
    current();
    if (
      publication.id !== jobId ||
      publication.mailboxId !== mailboxId ||
      publication.totalCount !== root.totalCount ||
      publication.readyCount !== root.readyCount ||
      publication.rejectedCount !== root.rejectedCount
    )
      refused();
  }
  destination();
  if (publication.state === "active") {
    let after: number | undefined,
      seen = 0;
    do {
      const page = await api.call(listSourceItems, {
        params: { id: jobId },
        query: { after },
        signal,
      });
      current();
      for (const item of page.items) {
        if (item.ordinal !== seen || item.state !== "verified") refused();
        const ordinal = seen++,
          record = await plan.entry(ordinal);
        current();
        if (
          item.sourceKey !== record.sourceKey ||
          item.sha256 !==
            archiveSha256(encodeArchiveMetadata(record, SOURCE_PLAN_LIMITS.recordBytes))
        )
          refused();
        if (record.issue) continue;
        const normalized = await plan.normalizedMetadata(ordinal),
          text = await plan.metadata(ordinal);
        current();
        const normalBytes = encodeArchiveMetadata(normalized, SOURCE_PLAN_LIMITS.recordBytes);
        if (
          normalBytes.length !== record.normalized!.size ||
          archiveSha256(normalBytes) !== record.normalized!.sha256
        )
          refused();
        const prepared = prepareArchiveV2Metadata(
            sourceSnapshotInput(
              record,
              normalized,
              mailboxId,
              root.source,
              item.sha256,
              sourceSpam(record, root.source, text),
              mapping,
            ),
            {
              source: root.source,
              sourceKey: record.sourceKey,
              metadata: text,
              labels: record.labels,
              sha256: record.mime!.sha256,
              size: record.mime!.size,
            },
          ),
          packets = [...prepared.beforeMime()],
          descriptor = packets.find((packet) => packet.role === "descriptor")!;
        let logicalBytes =
          record.mime!.size + packets.reduce((sum, packet) => sum + packet.size, 0);
        for (let index = 0; index < normalized.attachments.length; index++)
          logicalBytes += prepared.attachment(index).size + normalized.attachments[index]!.size;
        let { entry } = await api.call(c.registerSourcePublication, {
          params: { id: jobId, itemId: item.id },
          body: { logicalBytes, descriptor: { size: descriptor.size, sha256: descriptor.sha256 } },
          signal,
        });
        current();
        if (entry.state === "imported" || entry.state === "duplicate") continue;
        if (entry.state === "rejected") refused();
        const params = { id: jobId, entryId: entry.id };
        async function stage(
          source: Omit<ArchiveV2ByteSource, "role"> & { role: objects.ImportObjectRole },
        ) {
          current();
          const chunks = [];
          for (let start = 0; start < source.size; start += ARCHIVE_CHUNK_BYTES) {
            const bytes = await source.read(
              start,
              Math.min(source.size, start + ARCHIVE_CHUNK_BYTES),
            );
            current();
            chunks.push({ size: bytes.length, sha256: archiveSha256(bytes) });
          }
          let { object } = await api.call(objects.reserveImportObject, {
            params,
            body: {
              role: source.role,
              sourceId: source.id,
              size: source.size,
              sha256: source.sha256,
              chunks,
            },
            signal,
          });
          const objectId = object.id;
          function check() {
            current();
            if (
              object.id !== objectId ||
              object.role !== source.role ||
              object.sourceId !== source.id ||
              object.size !== source.size ||
              object.sha256 !== source.sha256
            )
              refused();
          }
          check();
          if (object.state === "ready") return;
          for (let index = 1; index <= chunks.length; index++) {
            current();
            if (object.receivedChunks.includes(index)) continue;
            const bytes = await source.read(
              (index - 1) * ARCHIVE_CHUNK_BYTES,
              Math.min(source.size, index * ARCHIVE_CHUNK_BYTES),
            );
            current();
            ({ object } = await api.call(objects.uploadImportObjectChunk, {
              params: { ...params, objectId, index },
              body: new Uint8Array(bytes),
              signal,
            }));
            check();
            if (!object.receivedChunks.includes(index)) refused();
          }
          ({ object } = await api.call(objects.sealImportObject, {
            params: { ...params, objectId },
            signal,
          }));
          check();
          if (object.state !== "ready") refused();
        }
        if (entry.state !== "importing") {
          await stage({
            role: "source-normalized",
            id: null,
            size: normalBytes.length,
            sha256: archiveSha256(normalBytes),
            async read(start, end) {
              return normalBytes.slice(start, end);
            },
          });
          for (const packet of packets) await stage(packet);
          if (!entry.metadataVerified)
            ({ entry } = await api.call(c.verifySourcePublicationMetadata, { params, signal }));
          current();
          if (!entry.metadataVerified) refused();
          if (!entry.snapshotVerified)
            ({ entry } = await api.call(c.verifySourcePublicationSnapshot, { params, signal }));
          current();
          if (!entry.snapshotVerified) refused();
          await stage({
            role: "mime",
            id: null,
            size: record.mime!.size,
            sha256: record.mime!.sha256,
            async read(start, end) {
              const bytes = await plan.mimeChunk(ordinal, Math.floor(start / ARCHIVE_CHUNK_BYTES));
              if (bytes.length !== end - start) refused();
              return bytes;
            },
          });
          for (let index = 0; index < normalized.attachments.length; index++) {
            const file = normalized.attachments[index]!;
            await stage(prepared.attachment(index));
            await stage({
              role: "attachment",
              id: file.id,
              size: file.size,
              sha256: file.sha256,
              async read(start, end) {
                const bytes = await plan.attachmentChunk(
                  ordinal,
                  index,
                  Math.floor(start / ARCHIVE_CHUNK_BYTES),
                );
                if (bytes.length !== end - start) refused();
                return bytes;
              },
            });
          }
        }
        let committed = false;
        for (
          let request = 0;
          request < Math.ceil(normalized.attachments.length / 2) + 4;
          request++
        ) {
          current();
          const result = await api.call(objects.publishImportSnapshot, { params, signal });
          current();
          if (
            result.entryId !== entry.id ||
            result.totalAttachments !== normalized.attachments.length
          )
            refused();
          if (result.state !== "preparing") {
            if (!result.mailId) refused();
            committed = true;
            break;
          }
        }
        if (!committed) refused();
        progress?.("Published source item " + seen + " of " + root.totalCount + "…");
      }
      after = page.nextOrdinal ?? undefined;
    } while (after !== undefined);
    if (seen !== root.totalCount) refused();
  }
  for (
    let request = 0;
    publication.state !== "complete" && request < Math.ceil(root.totalCount / 5) + 2;
    request++
  ) {
    current();
    const previous = publication.processedSourceItems;
    ({ publication } = await api.call(c.completeSourcePublication, {
      params: { id: jobId },
      signal,
    }));
    destination();
    if (publication.state !== "complete" && publication.processedSourceItems <= previous) refused();
  }
  if (publication.state !== "complete" || !publication.reconciled) refused();
  return { publication };
}
