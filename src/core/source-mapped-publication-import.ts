/** Explicit publication of an already verified source plan. One message/object
 * is live; this adapter never sends mail or dispatches automatic integrations. */
import { ApiError, type ApiClient } from "./api/client.ts";
import { archiveSha256, ARCHIVE_CHUNK_BYTES } from "./archive-hash.ts";
import { encodeArchiveMetadata } from "./archive-metadata.ts";
import { prepareArchiveV2Metadata } from "./portable-v2-metadata.ts";
import { sourceSnapshotInput } from "./source-publication-snapshot.ts";
import type { SourceArchivePlan } from "./mail-source-plan.ts";
import { SOURCE_PLAN_LIMITS } from "./mail-source-record.ts";
import { readSourceImport, sourceImportRoot } from "./contracts/mail-source-import.ts";
import { listSourceItems } from "./contracts/mail-source-items.ts";
import * as c from "./contracts/source-mapping-execution.ts";
import {
  sourceMappingPublicationBinding,
  readSourceMappingPublication,
  type SourceMappingPublicationBinding,
} from "./contracts/source-mapping-publication.ts";
import { bindImportMappingSourceRoot } from "./import-mapping-source.ts";
import { categoryDefinitionHash } from "./import-mapping-manifest.ts";
import * as objects from "./contracts/mail-import-v2.ts";
import type { ArchiveV2ByteSource } from "./portable-v2-writer.ts";
function refused(): never {
  throw new ApiError(
    409,
    "source_publication_resume_required",
    "Source publication was not confirmed. Review and explicitly resume the same journal.",
  );
}
export async function publishMappedSourcePlan(
  api: ApiClient,
  options: {
    plan: SourceArchivePlan;
    publication: SourceMappingPublicationBinding;
    signal?: AbortSignal;
    progress?: (message: string) => void;
  },
) {
  const { plan, signal, progress } = options,
    binding = sourceMappingPublicationBinding.parse(options.publication),
    captured = JSON.stringify(binding),
    jobId = binding.publicationId,
    sourceId = binding.sourceJournalId,
    mailboxId = binding.mailboxId,
    root = sourceImportRoot.parse(plan.summary),
    intent = bindImportMappingSourceRoot(
      "source-v2",
      encodeArchiveMetadata(root, 16384),
    ).rootSha256;
  if (intent !== binding.sourceRootSha256) refused();
  function current() {
    if (signal?.aborted)
      throw Object.assign(
        new Error("Source publication stopped. The journal remains available for explicit resume."),
        { name: "AbortError" },
      );
    if (
      bindImportMappingSourceRoot(
        "source-v2",
        encodeArchiveMetadata(sourceImportRoot.parse(plan.summary), 16384),
      ).rootSha256 !== intent ||
      JSON.stringify(sourceMappingPublicationBinding.parse(options.publication)) !== captured
    )
      refused();
  }
  current();
  const { job } = await api.call(readSourceImport, { params: { id: sourceId }, signal });
  current();
  if (
    job.id !== sourceId ||
    job.mailboxId !== mailboxId ||
    job.items.state !== "verified" ||
    bindImportMappingSourceRoot(
      "source-v2",
      encodeArchiveMetadata(sourceImportRoot.parse(job.root), 16384),
    ).rootSha256 !== intent
  )
    refused();
  const admitted = await api.call(readSourceMappingPublication, {
    params: { publicationId: jobId },
    signal,
  });
  current();
  const {
    state: _state,
    current: isCurrent,
    currentPublicationId,
    ...admittedBinding
  } = admitted.publication;
  if (
    !isCurrent ||
    currentPublicationId !== jobId ||
    JSON.stringify(sourceMappingPublicationBinding.parse(admittedBinding)) !== captured
  )
    refused();
  const report = await api.call(c.readMappedSourcePublication, {
    params: { publicationId: jobId },
    query: {},
    signal,
  });
  let publication = report.publication;
  function destination(actual: SourceMappingPublicationBinding) {
    current();
    if (
      JSON.stringify(sourceMappingPublicationBinding.parse(actual)) !== captured ||
      publication.id !== jobId ||
      publication.mailboxId !== mailboxId ||
      publication.totalCount !== root.totalCount ||
      publication.readyCount !== root.readyCount ||
      publication.rejectedCount !== root.rejectedCount
    )
      refused();
  }
  destination(report.binding);
  if (publication.state === "active") {
    let after: number | undefined,
      seen = 0;
    do {
      const page = await api.call(listSourceItems, {
        params: { id: sourceId },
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
          record.ordinal !== ordinal ||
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
        const preparationParams = { publicationId: jobId, sourceItemId: item.id };
        let preparation: c.SourceMappingExecutionReceipt | null = null;
        try {
          ({ preparation } = await api.call(c.readSourceMappingExecution, {
            params: preparationParams,
            signal,
          }));
        } catch (error) {
          current();
          if (!(error instanceof ApiError) || error.status !== 404) throw error;
        }
        current();
        let executionId = preparation?.id ?? null;
        function checkPreparation() {
          current();
          if (preparation === null) return;
          if (
            preparation.publicationId !== jobId ||
            preparation.sourceItemId !== item.id ||
            preparation.sourceItemSha256 !== item.sha256 ||
            preparation.id !== executionId
          )
            refused();
        }
        checkPreparation();
        while (preparation?.state !== "prepared") {
          const expectedRevision = preparation?.revision ?? 0;
          ({ preparation } = await api.call(c.stepSourceMappingExecution, {
            params: preparationParams,
            body: { sourceItemSha256: item.sha256, expectedRevision },
            signal,
          }));
          executionId ??= preparation.id;
          checkPreparation();
          if (preparation.revision !== expectedRevision + 1) refused();
          progress?.("Preparing source item " + seen + " of " + root.totalCount + "…");
        }
        const projection = preparation.projection;
        if (!projection || !preparation.projectionSha256 || preparation.revision < 1) refused();
        const target = projection.category;
        if (
          (target?.id ?? null) !== projection.state.categoryId ||
          (target !== null &&
            categoryDefinitionHash({
              name: target.name,
              description: target.description,
              color: target.color,
            }) !== target.definitionSha256)
        )
          refused();
        const base = sourceSnapshotInput(
          record,
          normalized,
          mailboxId,
          root.source,
          item.sha256,
          projection.state.spamVerdict === "spam",
        );
        for (const field of [
          "originFolder",
          "spamVerdict",
          "spamSource",
          "spamRevision",
          "spamClassifiedAt",
          "deliveryState",
        ] as const)
          if (base.message[field] !== projection.state[field]) refused();
        const prepared = prepareArchiveV2Metadata(
            {
              ...base,
              message: { ...base.message, ...projection.state },
              category: target
                ? {
                    id: target.id,
                    name: target.name,
                    description: target.description,
                    color: target.color,
                  }
                : null,
            },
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
        let { entry } = await api.call(c.registerMappedSourcePublication, {
          params: { publicationId: jobId, sourceItemId: item.id },
          body: {
            logicalBytes,
            descriptor: { size: descriptor.size, sha256: descriptor.sha256 },
            executionRevision: preparation.revision,
            projectionSha256: preparation.projectionSha256,
          },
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
            ({ entry } = await api.call(c.verifyMappedSourcePublicationMetadata, {
              params: { publicationId: jobId, entryId: entry.id },
              signal,
            }));
          current();
          if (!entry.metadataVerified) refused();
          if (!entry.snapshotVerified)
            ({ entry } = await api.call(c.verifyMappedSourcePublicationSnapshot, {
              params: { publicationId: jobId, entryId: entry.id },
              signal,
            }));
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
      if (
        page.nextOrdinal !== null &&
        (!page.items.length ||
          page.nextOrdinal !== seen - 1 ||
          (after !== undefined && page.nextOrdinal <= after))
      )
        refused();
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
    const completed = await api.call(c.completeMappedSourcePublication, {
      params: { publicationId: jobId },
      signal,
    });
    publication = completed.publication;
    destination(completed.binding);
    if (publication.state !== "complete" && publication.processedSourceItems <= previous) refused();
  }
  if (publication.state !== "complete" || !publication.reconciled) refused();
  return { publication };
}
