/** Raw-source publication authority. No send/forward/classification/integration port. */
import { and, asc, eq, gt, sql } from "drizzle-orm";
import {
  isLegacySourcePublication,
  sourcePublicationHeadSql,
  sourcePublicationHeadCondition,
} from "./source-publication-head.ts";
import { HTTPException } from "hono/http-exception";
import * as c from "../core/contracts/mail-source-publication.ts";
import * as mappedContracts from "../core/contracts/source-mapping-execution.ts";
import { openSourceMappingPublication } from "./source-mapping-publication.ts";
import {
  openPreparedSourceMappingExecution,
  sourceMappingExecutionCondition,
} from "./source-mapping-execution.ts";
import { sourceMappingPublicationCondition } from "./source-mapping-authority.ts";
import { sourcePublicationFinishPageCondition } from "./source-publication-finish.ts";
import { sourceImportRoot } from "../core/contracts/mail-source-import.ts";
import { sourceItemPreview } from "../core/contracts/mail-source-items.ts";
import { encodeArchiveMetadata, decodeArchiveMetadata } from "../core/archive-metadata.ts";
import { ArchiveSha256, archiveSha256 } from "../core/archive-hash.ts";
import { sourceMimeMetadata } from "../core/mail-source-mime.ts";
import { sourceSnapshotInput, sourceSpam } from "../core/source-publication-snapshot.ts";
import { prepareArchiveV2MetadataParts, decodeV2Evidence } from "../core/portable-v2-metadata.ts";
import { ARCHIVE_V2_INVENTORY_START, archiveV2InventoryNext } from "../core/portable-v2-state.ts";
import { createDb } from "./db/client.ts";
import { mail, mailImportJob, mailImportEntry, mailSourceItem } from "./db/schema/index.ts";
import { ownedSourceJob, sourceJobFolderMapping } from "./mail-source-import.ts";
import { mappedSourceFolder, sourceFolderMappingHash } from "../core/source-folder-mapping.ts";
import { readRetainedSourceItem } from "./mail-source-items.ts";
import {
  importObjectContext,
  importSnapshotDescriptor,
  sealedImportReference,
} from "./mail-import-objects.ts";
import { importCounts, ownedImport } from "./mail-transfer.ts";
import { fileBucket } from "./attachments.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";
const conflict = () =>
    new HTTPException(409, {
      message:
        "Source publication is incomplete or changed. Review and explicitly resume its journal.",
    }),
  invalid = () =>
    new HTTPException(422, {
      message: "Publication data does not match its verified source record.",
    }),
  unavailable = () =>
    new HTTPException(503, {
      message:
        "Source publication could not be verified. Retained evidence and its journal remain available.",
    });
const rootHash = (root: unknown) => archiveSha256(encodeArchiveMetadata(root, 16384));
async function authority(env: AppBindings, org: string, id: string) {
  const source = await ownedSourceJob(env, org, id),
    root = sourceImportRoot.parse(JSON.parse(source.root));
  if (
    source.state !== "source_verified" ||
    source.itemsState !== "verified" ||
    source.verifiedFiles !== root.sourceFileCount ||
    source.verifiedBytes !== root.sourceBytes ||
    source.verifiedItems !== root.totalCount ||
    source.readyItems !== root.readyCount ||
    source.rejectedItems !== root.rejectedCount ||
    source.inventoryHash !== root.sourceFilesSha256 ||
    source.itemsHash !== root.inventorySha256
  )
    throw conflict();
  return { source, root, folderMapping: sourceJobFolderMapping(source), db: createDb(env.DB) };
}
async function publication(env: AppBindings, org: string, id: string, allowMapped = false) {
  if (allowMapped) {
    const mappedPublication = await openSourceMappingPublication(env, org, id);
    return {
      source: mappedPublication.source.job,
      root: mappedPublication.source.root,
      folderMapping: undefined,
      db: createDb(env.DB),
      job: mappedPublication.job,
      mappedPublication,
    };
  }
  const ctx = await authority(env, org, id),
    job = await ownedImport(ctx.db, org, id);
  if (!isLegacySourcePublication(job)) throw conflict();
  const meta = c.sourcePublicationJobMetadata.parse(JSON.parse(job.metadata));
  if (
    job.sourceJournalId !== id ||
    job.mailboxId !== ctx.source.mailboxId ||
    job.source !== ctx.root.source ||
    job.expectedCount !== ctx.root.readyCount ||
    meta.sourceJournalId !== id ||
    meta.rootSha256 !== rootHash(ctx.root) ||
    (meta.folderMappingSha256 ?? null) !== sourceFolderMappingHash(ctx.folderMapping)
  )
    throw invalid();
  return { ...ctx, job, mappedPublication: null };
}
function entryReceipt(entry: typeof mailImportEntry.$inferSelect) {
  return c.sourcePublicationEntry.parse({
    id: entry.id,
    state: entry.state,
    reason: entry.reason,
    mailId: entry.mailId,
    snapshotVerified: entry.sourceSnapshotVerified,
    metadataVerified: entry.sourceMetadataVerified,
  });
}
async function jobReceipt(env: AppBindings, org: string, id: string, allowMapped = false) {
  const { job, root, db } = await publication(env, org, id, allowMapped),
    report = await importCounts(db, org, job);
  return c.sourcePublicationReceipt.parse({
    id: job.id,
    mailboxId: job.mailboxId,
    state: job.state,
    totalCount: root.totalCount,
    readyCount: root.readyCount,
    rejectedCount: root.rejectedCount,
    processedSourceItems: job.finishOrdinal,
    importedCount: report.counts.imported,
    duplicateCount: report.counts.duplicate,
    failedCount: report.counts.failed! + report.counts.rejected!,
    pendingCount:
      root.readyCount -
      report.counts.imported! -
      report.counts.duplicate! -
      report.counts.failed! -
      report.counts.rejected!,
    unavailableCount: report.counts.unavailable,
    reconciled:
      report.reconciled &&
      job.state === "complete" &&
      job.finishOrdinal === root.totalCount &&
      job.finishHash === root.inventorySha256,
  });
}
export async function beginSourcePublication(env: AppBindings, org: string, id: string) {
  const { source, root, folderMapping } = await authority(env, org, id),
    metadata = JSON.stringify(
      c.sourcePublicationJobMetadata.parse({
        format: "senlo-source-publication-v2",
        sourceJournalId: id,
        rootSha256: rootHash(root),
        ...(folderMapping === undefined
          ? {}
          : { folderMappingSha256: sourceFolderMappingHash(folderMapping) }),
      }),
    );
  if (source.publicationHeadId !== null && source.publicationHeadId !== id) throw conflict();
  const [existing] = await createDb(env.DB)
    .select()
    .from(mailImportJob)
    .where(and(eq(mailImportJob.id, id), eq(mailImportJob.organizationId, org)))
    .limit(1);
  if (
    existing &&
    (!isLegacySourcePublication(existing) ||
      existing.mailboxId !== source.mailboxId ||
      existing.source !== root.source ||
      existing.expectedCount !== root.readyCount ||
      JSON.stringify(c.sourcePublicationJobMetadata.parse(JSON.parse(existing.metadata))) !==
        metadata)
  )
    throw conflict();
  // Preserve validated legacy text, including accepted historical key order or
  // whitespace; neither head adoption nor retry rewrites the immutable binding.
  const claimedMetadata = existing?.metadata ?? metadata;
  const proof = `SELECT 1 FROM mail_source_job s JOIN mailbox b ON b.id=s.mailbox_id AND b.organization_id=s.organization_id
    WHERE s.id=? AND s.organization_id=? AND s.mailbox_id=? AND s.root=? AND s.folder_mapping IS ?
    AND s.state='source_verified' AND s.items_state='verified'
    AND s.verified_files=? AND s.verified_bytes=? AND s.inventory_hash=?
    AND s.verified_items=? AND s.ready_items=? AND s.rejected_items=? AND s.items_hash=?
    AND NOT EXISTS(SELECT 1 FROM source_mapping_publication_fence f WHERE f.id=s.id)`,
    proofArgs = [
      id,
      org,
      source.mailboxId,
      source.root,
      source.folderMapping,
      root.sourceFileCount,
      root.sourceBytes,
      root.sourceFilesSha256,
      root.totalCount,
      root.readyCount,
      root.rejectedCount,
      root.inventorySha256,
    ];
  let failed = false;
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO mail_import_job(id,organization_id,mailbox_id,source_journal_id,name,source,expected_count,metadata,state,created_at)
        SELECT ?,?,?,?,?,?,?,?,'active',? WHERE EXISTS(${proof} AND (s.publication_head_id IS NULL OR s.publication_head_id=?)) ON CONFLICT DO NOTHING`).bind(
        id,
        org,
        source.mailboxId,
        id,
        source.name,
        root.source,
        root.readyCount,
        claimedMetadata,
        new Date().toISOString(),
        ...proofArgs,
        id,
      ),
      env.DB.prepare(`UPDATE mail_source_job SET publication_head_id=? WHERE id=? AND organization_id=?
        AND (publication_head_id IS NULL OR publication_head_id=?) AND EXISTS(${proof})
        AND EXISTS(SELECT 1 FROM mail_import_job j WHERE j.id=? AND j.organization_id=? AND j.source_journal_id=?
          AND j.mailbox_id=? AND j.source=? AND j.expected_count=? AND j.metadata=?
          AND j.mapping_review_id IS NULL AND j.mapping_root_sha256 IS NULL AND j.mapping_index_revision IS NULL AND j.predecessor_publication_id IS NULL)`).bind(
        id,
        id,
        org,
        id,
        ...proofArgs,
        id,
        org,
        id,
        source.mailboxId,
        root.source,
        root.readyCount,
        claimedMetadata,
      ),
    ]);
  } catch {
    failed = true;
  }
  try {
    const current = await ownedSourceJob(env, org, id);
    if (current.publicationHeadId !== id) throw conflict();
    return await jobReceipt(env, org, id);
  } catch (error) {
    if (failed) throw unavailable();
    throw error;
  }
}

export async function registerSourcePublication(
  env: AppBindings,
  org: string,
  id: string,
  itemId: string,
  input: c.SourcePublicationEntryInput,
) {
  const { job, root, folderMapping, db } = await publication(env, org, id),
    { item, record } = await readRetainedSourceItem(env, org, id, itemId);
  if (
    record.issue ||
    !record.mime?.size ||
    !record.normalized?.size ||
    !record.receivedAt ||
    record.filename.length > 1000
  )
    throw invalid();
  const generated = record.metadata
      ? null
      : new TextEncoder().encode(record.generatedMetadata ?? "{}"),
    meta = c.sourcePublicationEntryMetadata.parse({
      ...input,
      format: "senlo-source-message-v2",
      sourceItemId: item.id,
      ordinal: item.ordinal,
      id: record.mime.sha256,
      fingerprint: item.sha256,
      normalized: { size: record.normalized.size, sha256: record.normalized.sha256 },
      attachmentCount: record.normalized.attachmentCount,
      sourceText: record.metadata
        ? { size: record.metadata.size, sha256: record.metadata.sha256 }
        : { size: generated!.length, sha256: archiveSha256(generated!) },
    }),
    metadata = JSON.stringify(meta),
    folder = mappedSourceFolder(record, folderMapping);
  if (input.logicalBytes < record.mime.size || job.expectedCount !== root.readyCount)
    throw invalid();
  let failed = false;
  try {
    await db.run(sql`INSERT INTO mail_import_entry(id,organization_id,job_id,source_key,protocol_version,source_record_id,source_item_id,source_fingerprint,source_ordinal,filename,sha256,size,metadata,folder,origin_folder,received_at,unread,starred,labels,state)
 SELECT ${crypto.randomUUID()},${org},${id},${item.sourceKey},3,${item.id},${item.id},${item.sha256},${item.ordinal},${record.filename},${record.mime.sha256},${record.mime.size},${metadata},${folder},${record.originFolder},${record.receivedAt},${+record.unread},${+record.starred},'[]','pending'
 WHERE EXISTS(SELECT 1 FROM mail_import_job j JOIN mail_source_item i ON i.job_id=j.source_journal_id AND i.organization_id=j.organization_id WHERE j.id=${id} AND j.organization_id=${org} AND j.state='active' AND i.id=${item.id} AND i.state='verified' AND i.sha256=${item.sha256}) AND ${sourcePublicationHeadCondition(id, org)} ON CONFLICT DO NOTHING`);
  } catch {
    failed = true;
  }
  const [entry] = await db
    .select()
    .from(mailImportEntry)
    .where(
      and(
        eq(mailImportEntry.organizationId, org),
        eq(mailImportEntry.jobId, id),
        sourcePublicationHeadCondition(id, org),
        eq(mailImportEntry.sourceItemId, item.id),
      ),
    )
    .limit(1);
  if (!entry) throw failed ? unavailable() : conflict();
  if (
    entry.protocolVersion !== 3 ||
    entry.metadata !== metadata ||
    entry.sha256 !== record.mime.sha256 ||
    entry.size !== record.mime.size ||
    entry.sourceOrdinal !== record.ordinal ||
    entry.sourceFingerprint !== item.sha256 ||
    entry.sourceRecordId !== item.id ||
    entry.folder !== folder ||
    entry.originFolder !== record.originFolder ||
    entry.receivedAt !== record.receivedAt ||
    entry.unread !== record.unread ||
    entry.starred !== record.starred
  )
    throw conflict();
  return entryReceipt(entry);
}
export async function registerMappedSourcePublication(
  env: AppBindings,
  org: string,
  id: string,
  itemId: string,
  input: ReturnType<typeof mappedContracts.sourceMappedPublicationEntryInput.parse>,
) {
  const ctx = await publication(env, org, id, true),
    prepared = await openPreparedSourceMappingExecution(env, org, id, itemId),
    { item, record } = await readRetainedSourceItem(env, org, ctx.source.id, itemId);
  if (
    record.issue ||
    !record.mime?.size ||
    !record.normalized?.size ||
    !record.receivedAt ||
    record.filename.length > 1000 ||
    input.executionRevision !== prepared.execution.revision ||
    input.projectionSha256 !== prepared.projectionSha256
  )
    throw conflict();
  const generated = record.metadata
      ? null
      : new TextEncoder().encode(record.generatedMetadata ?? "{}"),
    metadata = mappedContracts.sourceMappedPublicationEntryMetadata.parse({
      ...input,
      ...prepared.binding,
      format: "senlo-source-message-v3",
      executionId: prepared.execution.id,
      sourceItemId: item.id,
      ordinal: item.ordinal,
      id: record.mime.sha256,
      fingerprint: item.sha256,
      normalized: { size: record.normalized.size, sha256: record.normalized.sha256 },
      attachmentCount: record.normalized.attachmentCount,
      sourceText: record.metadata
        ? { size: record.metadata.size, sha256: record.metadata.sha256 }
        : { size: generated!.length, sha256: archiveSha256(generated!) },
    }),
    serialized = JSON.stringify(metadata),
    state = prepared.projection.state;
  if (input.logicalBytes < record.mime.size) throw invalid();
  let failed = false;
  try {
    await ctx.db
      .run(sql`INSERT INTO mail_import_entry(id,organization_id,job_id,source_mapping_execution_id,source_key,protocol_version,source_record_id,source_item_id,source_fingerprint,source_ordinal,filename,sha256,size,metadata,folder,origin_folder,received_at,unread,starred,labels,state)
      SELECT ${crypto.randomUUID()},${org},${id},${prepared.execution.id},${item.sourceKey},3,${item.id},${item.id},${item.sha256},${item.ordinal},${record.filename},${record.mime.sha256},${record.mime.size},${serialized},${state.folder},${record.originFolder},${record.receivedAt},${+state.unread},${+state.starred},'[]','pending'
      WHERE ${sourceMappingExecutionCondition(prepared)} ON CONFLICT DO NOTHING`);
  } catch {
    failed = true;
  }
  const [entry] = await ctx.db
    .select()
    .from(mailImportEntry)
    .where(
      and(
        eq(mailImportEntry.organizationId, org),
        eq(mailImportEntry.jobId, id),
        eq(mailImportEntry.sourceItemId, itemId),
        sourceMappingExecutionCondition(prepared),
      ),
    )
    .limit(1);
  if (!entry) throw failed ? unavailable() : conflict();
  if (
    entry.metadata !== serialized ||
    entry.sourceMappingExecutionId !== prepared.execution.id ||
    entry.protocolVersion !== 3 ||
    entry.sourceRecordId !== item.id ||
    entry.sourceFingerprint !== item.sha256 ||
    entry.sourceOrdinal !== item.ordinal ||
    entry.sourceKey !== item.sourceKey ||
    entry.sha256 !== record.mime.sha256 ||
    entry.size !== record.mime.size ||
    entry.filename !== record.filename ||
    entry.folder !== state.folder ||
    entry.originFolder !== record.originFolder ||
    entry.receivedAt !== record.receivedAt ||
    entry.unread !== state.unread ||
    entry.starred !== state.starred
  )
    throw conflict();
  return entryReceipt(entry);
}
async function sourceContext(
  env: AppBindings,
  org: string,
  id: string,
  entryId: string,
  allowMapped = false,
) {
  const ctx = await importObjectContext(env, org, id, entryId);
  if (ctx.kind !== "source" || !!ctx.mapping !== allowMapped) throw invalid();
  return ctx;
}
async function verifySourcePublicationMetadataWork(
  env: AppBindings,
  org: string,
  id: string,
  entryId: string,
  allowMapped = false,
) {
  const ctx = await sourceContext(env, org, id, entryId, allowMapped);
  if (ctx.entry.sourceMetadataVerified) return entryReceipt(ctx.entry);
  if (ctx.job.state !== "active" || !["pending", "failed"].includes(ctx.entry.state))
    throw conflict();
  const wire = await importSnapshotDescriptor(ctx, env, org);
  if (!wire.sourceEvidence) throw invalid();
  const evidence = await sealedImportReference(
      ctx,
      env,
      org,
      "evidence",
      null,
      wire.sourceEvidence,
      true,
    ),
    header = decodeV2Evidence(evidence.bytes!),
    source = await sealedImportReference(ctx, env, org, "source-metadata", null, header.metadata);
  const decoder = new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true }),
    encoder = new TextEncoder(),
    hash = new ArchiveSha256(),
    parts: string[] = [],
    transcodeBuffer = new Uint8Array(1024 * 1024);
  let size = 0;
  try {
    const add = (text: string) => {
      const buffer = transcodeBuffer;
      let offset = 0;
      while (offset < text.length) {
        const result = encoder.encodeInto(text.slice(offset), buffer);
        if (result.read === 0) throw invalid();
        hash.update(buffer.subarray(0, result.written));
        size += result.written;
        offset += result.read;
      }
      if (ctx.source.kind === "proton" && !ctx.mapping) parts.push(text);
    };
    for (let offset = 0; offset < source.object.size; offset += 1024 * 1024) {
      const length = Math.min(1024 * 1024, source.object.size - offset),
        part = await fileBucket(env).get(source.attempt.objectKey, {
          range: { offset, length },
          onlyIf: { etagMatches: source.attempt.etag! },
        });
      if (
        !part ||
        typeof (part as R2ObjectBody).arrayBuffer !== "function" ||
        part.version !== source.attempt.version
      )
        throw unavailable();
      const bytes = new Uint8Array(await (part as R2ObjectBody).arrayBuffer());
      if (bytes.length !== length) throw unavailable();
      add(decoder.decode(bytes, { stream: true }));
    }
    add(decoder.decode());
    const final = await fileBucket(env).head(source.attempt.objectKey);
    if (
      !final ||
      final.etag !== source.attempt.etag ||
      final.version !== source.attempt.version ||
      size !== ctx.metadata.sourceText.size ||
      hash.digest() !== ctx.metadata.sourceText.sha256
    )
      throw invalid();
    const { record } = await readRetainedSourceItem(
      env,
      org,
      ctx.source.job.id,
      ctx.metadata.sourceItemId,
    );
    const spam =
      ctx.mapping?.projection.originalSpam ?? sourceSpam(record, ctx.source.kind, parts.join(""));
    assertLiveService(env);
    await ctx.db
      .update(mailImportEntry)
      .set({ sourceMetadataVerified: true, sourceSpamVerdict: spam ? "spam" : "unknown" })
      .where(
        and(
          eq(mailImportEntry.id, entryId),
          eq(mailImportEntry.organizationId, org),
          eq(mailImportEntry.jobId, id),
          sourcePublicationHeadCondition(id, org),
          eq(mailImportEntry.sourceMetadataVerified, false),
          sql`${mailImportEntry.state} IN ('pending','failed')`,
          sql`EXISTS(SELECT 1 FROM mail_import_job WHERE id=${id} AND organization_id=${org} AND source_journal_id=${ctx.source.job.id} AND state='active')`,
          ctx.mapping ? sourceMappingExecutionCondition(ctx.mapping) : undefined,
        ),
      )
      .catch(() => undefined);
    const current = await sourceContext(env, org, id, entryId, allowMapped);
    if (
      !current.entry.sourceMetadataVerified ||
      current.entry.sourceSpamVerdict !== (spam ? "spam" : "unknown")
    )
      throw unavailable();
    return entryReceipt(current.entry);
  } finally {
    hash.destroy();
    parts.length = 0;
  }
}
async function verifySourcePublicationSnapshotWork(
  env: AppBindings,
  org: string,
  id: string,
  entryId: string,
  allowMapped = false,
) {
  const ctx = await sourceContext(env, org, id, entryId, allowMapped);
  if (ctx.entry.sourceSnapshotVerified) return entryReceipt(ctx.entry);
  if (
    !ctx.entry.sourceMetadataVerified ||
    ctx.job.state !== "active" ||
    !["pending", "failed"].includes(ctx.entry.state)
  )
    throw conflict();
  const { record } = await readRetainedSourceItem(
      env,
      org,
      ctx.job.sourceJournalId!,
      ctx.metadata.sourceItemId,
    ),
    normal = await sealedImportReference(
      ctx,
      env,
      org,
      "source-normalized",
      null,
      ctx.metadata.normalized,
      true,
    ),
    normalized = sourceMimeMetadata.parse(decodeArchiveMetadata(normal.bytes!, 8 * 1024 * 1024));
  if (normalized.attachments.length !== ctx.metadata.attachmentCount) throw invalid();
  const wire = await importSnapshotDescriptor(ctx, env, org);
  if (!wire.sourceEvidence) throw invalid();
  const evidence = await sealedImportReference(
      ctx,
      env,
      org,
      "evidence",
      null,
      wire.sourceEvidence,
      true,
    ),
    header = decodeV2Evidence(evidence.bytes!),
    source = await sealedImportReference(ctx, env, org, "source-metadata", null, header.metadata);
  const original = sourceSnapshotInput(
      record,
      normalized,
      ctx.job.mailboxId,
      ctx.source.kind,
      ctx.metadata.fingerprint,
      ctx.entry.sourceSpamVerdict === "spam",
      ctx.mapping ? undefined : sourceJobFolderMapping(ctx.source.job),
    ),
    category = ctx.mapping?.projection.category,
    projected = ctx.mapping
      ? {
          ...original,
          message: { ...original.message, ...ctx.mapping.projection.state },
          category: category
            ? {
                id: category.id,
                name: category.name,
                description: category.description,
                color: category.color,
              }
            : null,
        }
      : original;
  const expected = prepareArchiveV2MetadataParts(
    projected,
    {
      source: ctx.source.kind,
      sourceKey: record.sourceKey,
      metadata: { size: source.object.size, sha256: source.object.sha256 },
      labels: record.labels,
      sha256: record.mime!.sha256,
      size: record.mime!.size,
    },
    {
      role: "source-metadata",
      id: null,
      size: source.object.size,
      sha256: source.object.sha256,
      async read() {
        throw invalid();
      },
    },
  );
  const descriptor = [...expected.beforeMime()].find((packet) => packet.role === "descriptor")!,
    expectedEvidence = [...expected.beforeMime()].find((packet) => packet.role === "evidence")!;
  if (
    descriptor.size !== ctx.metadata.descriptor.size ||
    descriptor.sha256 !== ctx.metadata.descriptor.sha256 ||
    expectedEvidence.size !== evidence.object.size ||
    expectedEvidence.sha256 !== evidence.object.sha256
  )
    throw invalid();
  // Descriptor/index digests now bind every normalized file's exact metadata and bytes.
  await sealedImportReference(ctx, env, org, "attachment-index", null, wire.attachmentIndex);
  assertLiveService(env);
  await ctx.db
    .update(mailImportEntry)
    .set({ sourceSnapshotVerified: true })
    .where(
      and(
        eq(mailImportEntry.id, entryId),
        eq(mailImportEntry.organizationId, org),
        eq(mailImportEntry.jobId, id),
        sourcePublicationHeadCondition(id, org),
        eq(mailImportEntry.sourceMetadataVerified, true),
        sql`${mailImportEntry.state} IN ('pending','failed')`,
        sql`EXISTS(SELECT 1 FROM mail_import_job WHERE id=${id} AND organization_id=${org} AND source_journal_id=${ctx.source.job.id} AND state='active')`,
        ctx.mapping ? sourceMappingExecutionCondition(ctx.mapping) : undefined,
      ),
    )
    .catch(() => undefined);
  const current = await sourceContext(env, org, id, entryId, allowMapped);
  if (!current.entry.sourceSnapshotVerified) throw unavailable();
  return entryReceipt(current.entry);
}
export async function readSourcePublication(
  env: AppBindings,
  org: string,
  id: string,
  after?: number,
  allowMapped = false,
) {
  const { db, source } = await publication(env, org, id, allowMapped),
    items = await db
      .select({ item: mailSourceItem, entry: mailImportEntry })
      .from(mailSourceItem)
      .leftJoin(
        mailImportEntry,
        and(
          eq(mailImportEntry.sourceItemId, mailSourceItem.id),
          eq(mailImportEntry.jobId, id),
          eq(mailImportEntry.organizationId, org),
          eq(mailImportEntry.protocolVersion, 3),
        ),
      )
      .where(
        and(
          eq(mailSourceItem.organizationId, org),
          eq(mailSourceItem.jobId, source.id),
          after === undefined ? undefined : gt(mailSourceItem.ordinal, after),
        ),
      )
      .orderBy(asc(mailSourceItem.ordinal))
      .limit(6);
  return {
    publication: await jobReceipt(env, org, id, allowMapped),
    items: items.slice(0, 5).map(({ item, entry }) => ({
      ordinal: item.ordinal,
      sourceItemId: item.id,
      issue: sourceItemPreview.parse(JSON.parse(item.preview!)).issue,
      preview: sourceItemPreview.parse(JSON.parse(item.preview!)),
      entry: entry ? entryReceipt(entry) : null,
    })),
    nextOrdinal: items.length > 5 ? items[4]!.item.ordinal : null,
  };
}
export async function completeSourcePublication(
  env: AppBindings,
  org: string,
  id: string,
  allowMapped = false,
) {
  let { job, root, db, source, mappedPublication } = await publication(env, org, id, allowMapped);
  if (job.state === "complete") return jobReceipt(env, org, id, allowMapped);
  if (job.state === "active") {
    const report = await importCounts(db, org, job);
    if (
      report.counts.registered !== root.readyCount ||
      report.counts.imported! + report.counts.duplicate! !== root.readyCount ||
      report.counts.unavailable
    )
      throw conflict();
    await db.run(
      sql`UPDATE mail_import_job SET state='finishing',finish_ordinal=0,finish_hash=${ARCHIVE_V2_INVENTORY_START},finish_bytes=0 WHERE id=${id} AND organization_id=${org} AND state='active' AND source_journal_id=${source.id} AND ${sourcePublicationHeadCondition(id, org)} AND ${mappedPublication ? sourceMappingPublicationCondition(mappedPublication) : sql`1`} AND (SELECT COUNT(*) FROM mail_import_entry WHERE job_id=${id} AND organization_id=${org})=expected_count AND NOT EXISTS(SELECT 1 FROM mail_import_entry WHERE job_id=${id} AND organization_id=${org} AND (state NOT IN ('imported','duplicate') OR mail_id IS NULL))`,
    );
    job = await ownedImport(db, org, id);
  }
  if (
    job.state !== "finishing" ||
    job.finishOrdinal < 0 ||
    job.finishOrdinal > root.totalCount ||
    !job.finishHash ||
    !Number.isSafeInteger(job.finishBytes) ||
    job.finishBytes < 0
  )
    throw conflict();
  const page = await db
    .select({ item: mailSourceItem, entry: mailImportEntry })
    .from(mailSourceItem)
    .leftJoin(
      mailImportEntry,
      and(
        eq(mailImportEntry.sourceItemId, mailSourceItem.id),
        eq(mailImportEntry.jobId, id),
        eq(mailImportEntry.organizationId, org),
      ),
    )
    .where(
      and(
        eq(mailSourceItem.organizationId, org),
        eq(mailSourceItem.jobId, source.id),
        sql`${mailSourceItem.ordinal}>=${job.finishOrdinal}`,
      ),
    )
    .orderBy(asc(mailSourceItem.ordinal))
    .limit(5);
  if (!page.length) throw conflict();
  const executionProofs: ReturnType<typeof sourceMappingExecutionCondition>[] = [];
  let hash = job.finishHash,
    bytes = job.finishBytes;
  for (const [index, { item, entry }] of page.entries()) {
    if (item.ordinal !== job.finishOrdinal + index || item.state !== "verified") throw conflict();
    const preview = sourceItemPreview.parse(JSON.parse(item.preview!));
    if (preview.issue) {
      if (entry) throw conflict();
    } else {
      if (
        !entry ||
        entry.protocolVersion !== 3 ||
        entry.sourceRecordId !== item.id ||
        entry.sourceOrdinal !== item.ordinal ||
        entry.sourceFingerprint !== item.sha256 ||
        entry.sourceKey !== item.sourceKey ||
        !entry.sourceMetadataVerified ||
        !entry.sourceSnapshotVerified ||
        !["imported", "duplicate"].includes(entry.state) ||
        !entry.mailId
      )
        throw conflict();
      const [owned] = await db
        .select({ id: mail.id })
        .from(mail)
        .where(
          and(
            eq(mail.id, entry.mailId),
            eq(mail.organizationId, org),
            eq(mail.mailboxId, job.mailboxId),
          ),
        )
        .limit(1);
      if (!owned) throw conflict();
      const prepared = allowMapped
        ? await openPreparedSourceMappingExecution(env, org, id, item.id)
        : null;
      const metadata = allowMapped
        ? mappedContracts.sourceMappedPublicationEntryMetadata.parse(JSON.parse(entry.metadata))
        : c.sourcePublicationEntryMetadata.parse(JSON.parse(entry.metadata));
      if (prepared) {
        const checked = await importObjectContext(env, org, id, entry.id);
        if (checked.kind !== "source" || !checked.mapping) throw conflict();
        // The page guard separately captures the admitted entry tuple.
        executionProofs.push(sourceMappingExecutionCondition(prepared, "finishing"));
      }
      if (
        metadata.sourceItemId !== item.id ||
        metadata.fingerprint !== item.sha256 ||
        metadata.ordinal !== item.ordinal
      )
        throw invalid();
      bytes += metadata.logicalBytes;
      if (!Number.isSafeInteger(bytes)) throw invalid();
    }
    hash = archiveV2InventoryNext(hash, item.sourceKey, item.sha256);
  }
  const ordinal = job.finishOrdinal + page.length,
    complete = ordinal === root.totalCount;
  if (ordinal > root.totalCount || (complete && hash !== root.inventorySha256)) throw invalid();
  const held = sql`${sourcePublicationHeadCondition(id, org)} AND ${sourcePublicationFinishPageCondition(org, id, source.id, page)} AND ${mappedPublication ? sourceMappingPublicationCondition(mappedPublication, "finishing") : sql`1`} AND ${executionProofs.length ? sql.join(executionProofs, sql` AND `) : sql`1`} AND EXISTS(SELECT 1 FROM mail_import_job WHERE id=${id} AND organization_id=${org} AND state='finishing' AND finish_ordinal=${job.finishOrdinal} AND finish_hash=${job.finishHash} AND finish_bytes=${job.finishBytes})`;
  const replies = page
    .filter(({ entry }) => entry?.state === "imported")
    .map(({ entry }) =>
      db
        .update(mail)
        .set({
          replyToId: sql`(SELECT candidate.id FROM mail candidate WHERE candidate.organization_id=${org} AND candidate.mailbox_id=${job.mailboxId} AND candidate.rfc_message_id=json_extract(mail.in_reply_to,'$[0]') AND candidate.id!=mail.id LIMIT 1)`,
        })
        .where(
          and(
            eq(mail.id, entry!.mailId!),
            eq(mail.organizationId, org),
            eq(mail.mailboxId, job.mailboxId),
            eq(mail.sendRevision, 0),
            sql`${mail.replyToId} IS NULL`,
            sql`json_array_length(${mail.inReplyTo})=1`,
            sql`(SELECT COUNT(*) FROM (SELECT candidate.id FROM mail candidate WHERE candidate.organization_id=${org} AND candidate.mailbox_id=${job.mailboxId} AND candidate.rfc_message_id=json_extract(mail.in_reply_to,'$[0]') AND candidate.id!=mail.id LIMIT 2))=1`,
            held,
          ),
        ),
    );
  const checkpoint = db
    .update(mailImportJob)
    .set({
      finishOrdinal: ordinal,
      finishHash: hash,
      finishBytes: bytes,
      state: complete ? "complete" : "finishing",
    })
    .where(
      and(
        eq(mailImportJob.id, id),
        eq(mailImportJob.organizationId, org),
        eq(mailImportJob.state, "finishing"),
        eq(mailImportJob.finishOrdinal, job.finishOrdinal),
        eq(mailImportJob.finishHash, job.finishHash),
        eq(mailImportJob.finishBytes, job.finishBytes),
        held,
      ),
    );
  const [first, ...rest] = replies;
  await db.batch(first ? [first, ...rest, checkpoint] : [checkpoint]).catch(() => undefined);
  const current = await ownedImport(db, org, id);
  if (current.finishOrdinal < ordinal || (complete && current.state !== "complete"))
    throw unavailable();
  return jobReceipt(env, org, id, allowMapped);
}

async function validation(
  env: AppBindings,
  org: string,
  id: string,
  entryId: string,
  kind: "metadata" | "snapshot",
  allowMapped = false,
) {
  try {
    return await (
      kind === "metadata"
        ? verifySourcePublicationMetadataWork
        : verifySourcePublicationSnapshotWork
    )(env, org, id, entryId, allowMapped);
  } catch (error) {
    const status = error instanceof HTTPException ? error.status : 500;
    if (!allowMapped && [409, 422, 500, 503].includes(status)) {
      const field = kind === "metadata" ? "source_metadata_verified" : "source_snapshot_verified";
      await env.DB.prepare(
        `UPDATE mail_import_entry SET state='failed',reason=? WHERE id=? AND organization_id=? AND job_id=? AND protocol_version=3 AND state IN ('pending','failed') AND ${field}=0 AND EXISTS(SELECT 1 FROM mail_import_job WHERE id=? AND organization_id=? AND source_journal_id=? AND state='active') AND ${sourcePublicationHeadSql("mail_import_entry.job_id", "mail_import_entry.organization_id")}`,
      )
        .bind(
          kind === "metadata"
            ? "source_metadata_verification_failed"
            : "source_snapshot_verification_failed",
          entryId,
          org,
          id,
          id,
          org,
          id,
        )
        .run()
        .catch(() => undefined);
    }
    throw error;
  }
}
export const verifySourcePublicationMetadata = (
  env: AppBindings,
  org: string,
  id: string,
  entryId: string,
) => validation(env, org, id, entryId, "metadata");
export const verifySourcePublicationSnapshot = (
  env: AppBindings,
  org: string,
  id: string,
  entryId: string,
) => validation(env, org, id, entryId, "snapshot");

export const verifyMappedSourcePublicationMetadata = (
  env: AppBindings,
  org: string,
  id: string,
  entryId: string,
) => validation(env, org, id, entryId, "metadata", true);
export const verifyMappedSourcePublicationSnapshot = (
  env: AppBindings,
  org: string,
  id: string,
  entryId: string,
) => validation(env, org, id, entryId, "snapshot", true);
export async function readMappedSourcePublication(
  env: AppBindings,
  org: string,
  id: string,
  after?: number,
) {
  const context = await openSourceMappingPublication(env, org, id);
  return { ...(await readSourcePublication(env, org, id, after, true)), binding: context.binding };
}
export async function completeMappedSourcePublication(env: AppBindings, org: string, id: string) {
  const context = await openSourceMappingPublication(env, org, id, { current: true });
  return {
    publication: await completeSourcePublication(env, org, id, true),
    binding: context.binding,
  };
}
