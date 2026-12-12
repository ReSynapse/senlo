/** Private v2 staging. No mail, forwarding, calendar or Notion publication lives
 * here. Each seal generation has a distinct key and a durable attempt record. */
import { assertStorageAvailable } from "./storage-quota.ts";
import { and, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  isLegacySourcePublication,
  sourcePublicationHeadSql,
  sourcePublicationHeadCondition,
} from "./source-publication-head.ts";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { ArchiveSha256, archiveSha256 } from "../core/archive-hash.ts";
import { encodeArchiveJson } from "../core/archive-json.ts";
import { PORTABLE_V2_LIMITS } from "../core/contracts/mail-archive-v2.ts";
import {
  importObjectInput,
  importObjectSchema,
  portableV2EntryMetadata,
  portableV2JobMetadata,
  type ImportObjectInput,
  type ImportObjectRole,
} from "../core/contracts/mail-import-v2.ts";
import {
  decodeV2Descriptor,
  decodeV2Evidence,
  decodeV2AttachmentIndex,
  decodeV2AttachmentMetadata,
  archiveV2PreviewTime,
} from "../core/portable-v2-metadata.ts";
import { fileBucket } from "./attachments.ts";
import { workspaceObject } from "./object-encryption.ts";
import { createDb } from "./db/client.ts";
import {
  mailSourceJob,
  mailSourceItem,
  mailImportEntry,
  mailImportObject,
  mailImportObjectAttempt,
} from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { ownedImport } from "./mail-transfer.ts";
import { assertLiveService } from "./recovery-mode.ts";
import {
  sourcePublicationEntryMetadata,
  sourcePublicationJobMetadata,
} from "../core/contracts/mail-source-publication.ts";
import { sourceMappedPublicationEntryMetadata } from "../core/contracts/source-mapping-execution.ts";
import { sourceMappingPublicationBinding } from "../core/contracts/source-mapping-publication.ts";
import {
  openPreparedSourceMappingExecution,
  sourceMappingExecutionCondition,
  sourceMappingExecutionStatement,
  SOURCE_MAPPING_EXECUTION_SQL,
  SOURCE_MAPPING_EXECUTION_PUBLICATION_SQL,
  SOURCE_MAPPING_EXECUTION_ORGANIZATION_SQL,
} from "./source-mapping-execution.ts";
import { sourceImportRoot } from "../core/contracts/mail-source-import.ts";
import { encodeArchiveMetadata } from "../core/archive-metadata.ts";
import { sourceJobFolderMapping } from "./mail-source-import.ts";
import { sourceFolderMappingHash } from "../core/source-folder-mapping.ts";

type ObjectRow = typeof mailImportObject.$inferSelect;
const LEASE_MS = 5 * 60_000;
const PART_BYTES = 5 * 1024 * 1024;
const conflict = () =>
  new HTTPException(409, {
    message: "Import staging changed or is processing. Refresh its receipt.",
  });
const unavailable = () =>
  new HTTPException(503, {
    message:
      "Private import data could not be verified. Its journal is retained; refresh and retry.",
  });
const invalid = () =>
  new HTTPException(422, { message: "Import data disagrees with its reviewed manifest." });

async function context(env: AppBindings, orgId: string, jobId: string, entryId: string) {
  assertLiveService(env);
  const db = createDb(env.DB),
    job = await ownedImport(db, orgId, jobId);
  const [entry] = await db
    .select()
    .from(mailImportEntry)
    .where(
      and(
        eq(mailImportEntry.id, entryId),
        eq(mailImportEntry.jobId, jobId),
        eq(mailImportEntry.organizationId, orgId),
      ),
    )
    .limit(1);
  if (!entry) throw new HTTPException(404, { message: "Import item not found." });
  if (job.sourceJournalId !== null) {
    let mapping =
      job.mappingReviewId === null
        ? null
        : await openPreparedSourceMappingExecution(env, orgId, jobId, entry.sourceItemId ?? "");
    if (!mapping && !isLegacySourcePublication(job)) throw conflict();
    const declaration = sourcePublicationJobMetadata.safeParse(JSON.parse(job.metadata)),
      legacy = declaration.success ? declaration.data : null,
      meta = mapping
        ? sourceMappedPublicationEntryMetadata.safeParse(JSON.parse(entry.metadata))
        : sourcePublicationEntryMetadata.safeParse(JSON.parse(entry.metadata));
    if (mapping) {
      const mapped = sourceMappedPublicationEntryMetadata.parse(JSON.parse(entry.metadata)),
        binding = sourceMappingPublicationBinding.parse(
          Object.fromEntries(
            Object.keys(mapping.binding).map((key) => [key, mapped[key as keyof typeof mapped]]),
          ),
        );
      if (
        JSON.stringify(binding) !== JSON.stringify(mapping.binding) ||
        entry.sourceMappingExecutionId !== mapping.execution.id ||
        mapped.executionId !== mapping.execution.id ||
        mapped.executionRevision !== mapping.execution.revision ||
        mapped.projectionSha256 !== mapping.projectionSha256 ||
        entry.filename !== mapping.record.filename
      )
        throw invalid();
      // The prepared projection is immutable, and so is its admitted descriptor
      // declaration. Repeat that entry tuple after asynchronous object work.
      mapping = {
        ...mapping,
        writeGuard: {
          sql: `${mapping.writeGuard.sql} AND EXISTS(SELECT 1 FROM mail_import_entry __mapping_entry
          WHERE (__mapping_entry.id,__mapping_entry.organization_id,__mapping_entry.job_id,
            __mapping_entry.source_mapping_execution_id,__mapping_entry.metadata,__mapping_entry.protocol_version,
            __mapping_entry.source_item_id,__mapping_entry.source_record_id,__mapping_entry.source_fingerprint,
            __mapping_entry.source_ordinal,__mapping_entry.source_key,__mapping_entry.sha256,__mapping_entry.size,
            __mapping_entry.filename,__mapping_entry.folder,__mapping_entry.origin_folder,__mapping_entry.received_at,
            __mapping_entry.unread,__mapping_entry.starred)
          IS (?,?,?,?,?,3,?,?,?,?,?,?,?,?,?,?,?,?,?))`,
          args: [
            ...mapping.writeGuard.args,
            entry.id,
            orgId,
            jobId,
            entry.sourceMappingExecutionId,
            entry.metadata,
            entry.sourceItemId,
            entry.sourceRecordId,
            entry.sourceFingerprint,
            entry.sourceOrdinal,
            entry.sourceKey,
            entry.sha256,
            entry.size,
            entry.filename,
            entry.folder,
            entry.originFolder,
            entry.receivedAt,
            +entry.unread,
            +entry.starred,
          ],
        },
      };
    } else if (entry.sourceMappingExecutionId !== null) throw invalid();
    const [source] = await db
      .select()
      .from(mailSourceJob)
      .where(
        and(
          eq(mailSourceJob.id, job.sourceJournalId),
          eq(mailSourceJob.organizationId, orgId),
          eq(mailSourceJob.mailboxId, job.mailboxId),
        ),
      )
      .limit(1);
    const [item] = await db
      .select()
      .from(mailSourceItem)
      .where(
        and(
          eq(mailSourceItem.id, entry.sourceItemId ?? ""),
          eq(mailSourceItem.organizationId, orgId),
          eq(mailSourceItem.jobId, job.sourceJournalId),
        ),
      )
      .limit(1);
    if ((!mapping && !legacy) || !meta.success || !source || !item) throw invalid();
    const root = sourceImportRoot.parse(JSON.parse(source.root)),
      metadata = meta.data;
    if (
      source.state !== "source_verified" ||
      source.verifiedFiles !== root.sourceFileCount ||
      source.verifiedBytes !== root.sourceBytes ||
      source.verifiedItems !== root.totalCount ||
      source.readyItems !== root.readyCount ||
      source.rejectedItems !== root.rejectedCount ||
      source.inventoryHash !== root.sourceFilesSha256 ||
      source.itemsHash !== root.inventorySha256 ||
      source.itemsState !== "verified" ||
      item.state !== "verified" ||
      job.source !== root.source ||
      job.expectedCount !== root.readyCount ||
      (!mapping &&
        (legacy!.sourceJournalId !== source.id ||
          legacy!.rootSha256 !== archiveSha256(encodeArchiveMetadata(root, 16384)) ||
          (legacy!.folderMappingSha256 ?? null) !==
            sourceFolderMappingHash(sourceJobFolderMapping(source)))) ||
      entry.protocolVersion !== 3 ||
      entry.sourceKey !== item.sourceKey ||
      entry.sourceRecordId !== item.id ||
      entry.sourceFingerprint !== item.sha256 ||
      entry.sourceOrdinal !== item.ordinal ||
      metadata.sourceItemId !== item.id ||
      metadata.fingerprint !== item.sha256 ||
      metadata.ordinal !== item.ordinal ||
      metadata.id !== entry.sha256
    )
      throw invalid();
    return {
      db,
      job,
      entry,
      root: null,
      metadata,
      kind: "source" as const,
      mapping,
      sourceMailboxId: job.mailboxId,
      source: { job: source, item, kind: root.source },
    };
  }
  let root: z.output<typeof portableV2JobMetadata>,
    metadata: z.output<typeof portableV2EntryMetadata>;
  try {
    root = portableV2JobMetadata.parse(JSON.parse(job.metadata));
    metadata = portableV2EntryMetadata.parse(JSON.parse(entry.metadata));
  } catch {
    throw invalid();
  }
  if (
    job.source !== "portable" ||
    entry.protocolVersion !== 2 ||
    entry.sourceRecordId !== metadata.id ||
    entry.sourceFingerprint !== metadata.fingerprint ||
    entry.sourceOrdinal !== metadata.ordinal ||
    job.expectedCount !== root.root.totalCount ||
    metadata.ordinal >= job.expectedCount ||
    entry.sourceKey !==
      archiveSha256(
        encodeArchiveJson(
          { exportId: root.root.exportId, id: metadata.id, fingerprint: metadata.fingerprint },
          PORTABLE_V2_LIMITS.indexRecordBytes,
        ),
      )
  )
    throw invalid();
  return {
    db,
    job,
    entry,
    root: root.root,
    metadata,
    kind: "portable" as const,
    mapping: null,
    sourceMailboxId: root.root.mailbox.id,
    source: null,
  };
}
type Context = Awaited<ReturnType<typeof context>>;
function headSql(ctx: Context, job: string, org: string) {
  return ctx.mapping
    ? `((${job})=${SOURCE_MAPPING_EXECUTION_PUBLICATION_SQL} AND (${org})=${SOURCE_MAPPING_EXECUTION_ORGANIZATION_SQL} AND ${SOURCE_MAPPING_EXECUTION_SQL})`
    : sourcePublicationHeadSql(job, org);
}
function headCondition(ctx: Context, job: string, org: string) {
  return ctx.mapping
    ? sourceMappingExecutionCondition(ctx.mapping)
    : sourcePublicationHeadCondition(job, org);
}
function fixedObjectEntryCondition(ctx: Context, objectId: string) {
  return sql`EXISTS(SELECT 1 FROM mail_import_object __fixed_object WHERE __fixed_object.id=${objectId}
    AND __fixed_object.organization_id=${ctx.entry.organizationId} AND __fixed_object.entry_id=${ctx.entry.id})`;
}
function writable(ctx: Context) {
  if (ctx.kind === "source" && ctx.source.job.publicationHeadId !== ctx.job.id) throw conflict();
  if (ctx.job.state !== "active" || !["pending", "failed"].includes(ctx.entry.state))
    throw conflict();
}
function declaration(row: ObjectRow): ImportObjectInput {
  try {
    const input = importObjectInput.parse({
      role: row.role,
      sourceId: row.sourceId || null,
      size: row.size,
      sha256: row.sha256,
      chunks: JSON.parse(row.chunks),
    });
    const complete = 2 ** input.chunks.length - 1;
    if (
      !Number.isSafeInteger(row.receivedMask) ||
      row.receivedMask < 0 ||
      row.receivedMask > complete ||
      (["ready", "sealing"].includes(row.state) && row.receivedMask !== complete)
    )
      throw unavailable();
    return input;
  } catch {
    throw unavailable();
  }
}
function receipt(row: ObjectRow) {
  const { chunks, ...input } = declaration(row);
  return importObjectSchema.parse({
    ...input,
    id: row.id,
    state: row.state,
    receivedChunks: chunks.flatMap((_, i) =>
      Math.floor(row.receivedMask / 2 ** i) % 2 ? [i + 1] : [],
    ),
  });
}
async function ownedObject(ctx: Context, orgId: string, id: string) {
  const [row] = await ctx.db
    .select()
    .from(mailImportObject)
    .where(
      and(
        eq(mailImportObject.organizationId, orgId),
        eq(mailImportObject.entryId, ctx.entry.id),
        eq(mailImportObject.id, id),
      ),
    )
    .limit(1);
  if (!row) throw new HTTPException(404, { message: "Import object not found." });
  return row;
}
export function importChunkKey(objectId: string, index: number) {
  // IDs come from a server reservation, never a source filename.
  return `mail-import-v2/chunks/${objectId}/${index}`;
}
async function verifiedBytes(
  env: AppBindings,
  key: string,
  size: number,
  sha256: string,
  collect = false,
) {
  const bucket = fileBucket(env),
    first = await bucket.head(key).catch(() => {
      throw unavailable();
    });
  if (!first || first.size !== size) throw unavailable();
  const hash = new ArchiveSha256(),
    bytes = collect ? new Uint8Array(size) : undefined;
  try {
    for (let offset = 0; offset < size; offset += PORTABLE_V2_LIMITS.chunkBytes) {
      const length = Math.min(PORTABLE_V2_LIMITS.chunkBytes, size - offset);
      const part = await bucket.get(key, {
        range: { offset, length },
        onlyIf: { etagMatches: first.etag },
      });
      // Do not probe `.body`: the local RPC proxy transfers that stream when
      // inspected. Check the read method, then consume it exactly once.
      if (
        !part ||
        typeof (part as R2ObjectBody).arrayBuffer !== "function" ||
        part.version !== first.version
      )
        throw unavailable();
      const chunk = new Uint8Array(await (part as R2ObjectBody).arrayBuffer());
      if (chunk.length !== length) throw unavailable();
      hash.update(chunk);
      bytes?.set(chunk, offset);
    }
    const final = await bucket.head(key);
    if (
      hash.digest() !== sha256 ||
      !final ||
      final.version !== first.version ||
      final.etag !== first.etag ||
      final.size !== size
    )
      throw unavailable();
    return { head: final, bytes };
  } catch {
    throw unavailable();
  } finally {
    hash.destroy();
  }
}
async function readyAttempt(ctx: Context, orgId: string, object: ObjectRow) {
  if (object.state !== "ready" || !object.currentAttemptId) throw conflict();
  const [attempt] = await ctx.db
    .select()
    .from(mailImportObjectAttempt)
    .where(
      and(
        eq(mailImportObjectAttempt.organizationId, orgId),
        eq(mailImportObjectAttempt.objectId, object.id),
        eq(mailImportObjectAttempt.id, object.currentAttemptId),
        eq(mailImportObjectAttempt.state, "ready"),
      ),
    )
    .limit(1);
  if (!attempt || !attempt.etag || !attempt.version) throw unavailable();
  return attempt;
}
/** Server-only receipt lookup. Content packets are rehashed; large immutable
 * assets use the sealed digest plus a current R2 version/etag proof. */
export async function sealedImportReference(
  ctx: Context,
  env: AppBindings,
  orgId: string,
  role: ImportObjectRole,
  sourceId: string | null,
  expected: { size: number; sha256: string },
  collect = false,
) {
  const ready = alias(mailImportObjectAttempt, "sealed_import_attempt");
  // One SQL snapshot retains the owned object even when its current attempt is
  // missing, foreign or non-ready, so its failure category remains distinct.
  const [reference] = await ctx.db
    .select({ object: mailImportObject, attempt: ready })
    .from(mailImportObject)
    .leftJoin(
      ready,
      and(
        eq(ready.organizationId, mailImportObject.organizationId),
        eq(ready.objectId, mailImportObject.id),
        eq(ready.id, mailImportObject.currentAttemptId),
        eq(ready.state, "ready"),
      ),
    )
    .where(
      and(
        eq(mailImportObject.organizationId, orgId),
        eq(mailImportObject.entryId, ctx.entry.id),
        eq(mailImportObject.role, role),
        eq(mailImportObject.sourceId, sourceId ?? ""),
      ),
    )
    .limit(1);
  if (!reference) throw conflict();
  const { object, attempt } = reference;
  declaration(object);
  if (object.size !== expected.size || object.sha256 !== expected.sha256) throw unavailable();
  if (object.state !== "ready" || !object.currentAttemptId) throw conflict();
  if (!attempt || !attempt.etag || !attempt.version) throw unavailable();
  const checked = collect
    ? await verifiedBytes(env, attempt.objectKey, object.size, object.sha256, true)
    : { head: await fileBucket(env).head(attempt.objectKey), bytes: undefined };
  if (
    !checked.head ||
    checked.head.size !== object.size ||
    checked.head.etag !== attempt.etag ||
    checked.head.version !== attempt.version
  )
    throw unavailable();
  return { object, attempt, bytes: checked.bytes };
}
async function ownedPacket(
  ctx: Context,
  env: AppBindings,
  orgId: string,
  role: ImportObjectRole,
  sourceId: string | null,
  expected: { size: number; sha256: string },
) {
  return (await sealedImportReference(ctx, env, orgId, role, sourceId, expected, true)).bytes!;
}
async function descriptor(ctx: Context, env: AppBindings, orgId: string) {
  const bytes = await ownedPacket(ctx, env, orgId, "descriptor", null, ctx.metadata.descriptor);
  try {
    const saved = decodeV2Descriptor(bytes);
    if (
      saved.message.id !== ctx.metadata.id ||
      saved.fingerprint !== ctx.metadata.fingerprint ||
      saved.message.mailboxId !== ctx.sourceMailboxId ||
      saved.eml.size !== ctx.entry.size ||
      saved.eml.sha256 !== ctx.entry.sha256 ||
      saved.message.folder !== ctx.entry.folder ||
      saved.message.originFolder !== ctx.entry.originFolder ||
      archiveV2PreviewTime(saved.message.receivedAt) !== ctx.entry.receivedAt ||
      saved.message.unread !== ctx.entry.unread ||
      saved.message.starred !== ctx.entry.starred
    )
      throw invalid();
    return saved;
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw invalid();
  }
}
export { context as importObjectContext, descriptor as importSnapshotDescriptor };
export async function reserveObject(
  env: AppBindings,
  orgId: string,
  jobId: string,
  entryId: string,
  input: ImportObjectInput,
) {
  const ctx = await context(env, orgId, jobId, entryId);
  writable(ctx);
  input = importObjectInput.parse(input);
  let expected: { size: number; sha256: string } | undefined;
  if (input.role === "source-normalized")
    expected = ctx.kind === "source" ? ctx.metadata.normalized : undefined;
  else if (input.role === "descriptor") expected = ctx.metadata.descriptor;
  else {
    const saved = await descriptor(ctx, env, orgId);
    if (input.role === "attachment-index") expected = saved.attachmentIndex;
    else if (input.role === "mime") expected = saved.eml;
    else if (input.role === "evidence") expected = saved.sourceEvidence ?? undefined;
    else if (input.role === "source-metadata") {
      if (!saved.sourceEvidence) throw invalid();
      const bytes = await ownedPacket(ctx, env, orgId, "evidence", null, saved.sourceEvidence);
      try {
        const evidence = decodeV2Evidence(bytes);
        if (evidence.sha256 !== saved.eml.sha256 || evidence.size !== saved.eml.size)
          throw invalid();
        expected = evidence.metadata;
      } catch (error) {
        if (error instanceof HTTPException) throw error;
        throw invalid();
      }
    } else {
      const bytes = await ownedPacket(
        ctx,
        env,
        orgId,
        "attachment-index",
        null,
        saved.attachmentIndex,
      );
      let index;
      try {
        index = decodeV2AttachmentIndex(bytes);
        if (index.length !== saved.attachmentIndex.count) throw invalid();
      } catch (error) {
        if (error instanceof HTTPException) throw error;
        throw invalid();
      }
      const file = index.find((file) => file.id === input.sourceId);
      if (file && input.role === "attachment-metadata") expected = file.metadata;
      else if (file && input.role === "attachment") {
        const metadata = await ownedPacket(
          ctx,
          env,
          orgId,
          "attachment-metadata",
          file.id,
          file.metadata,
        );
        try {
          const decoded = decodeV2AttachmentMetadata(metadata);
          if (
            decoded.id !== file.id ||
            decoded.size !== file.size ||
            decoded.sha256 !== file.sha256
          )
            throw invalid();
        } catch (error) {
          if (error instanceof HTTPException) throw error;
          throw invalid();
        }
        expected = file;
      }
    }
  }
  if (!expected || expected.size !== input.size || expected.sha256 !== input.sha256)
    throw invalid();
  await sourceMappingExecutionStatement(
    env,
    ctx.mapping,
    `INSERT INTO mail_import_object (id,organization_id,entry_id,role,source_id,size,sha256,chunks,created_at)
    SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mail_import_entry e JOIN mail_import_job j ON j.id=e.job_id
      WHERE e.id=? AND e.organization_id=? AND e.job_id=? AND e.state IN ('pending','failed') AND j.organization_id=? AND j.state='active' AND ${headSql(ctx, "j.id", "j.organization_id")})
    ON CONFLICT(entry_id,role,source_id) DO NOTHING`,
  )
    .bind(
      crypto.randomUUID(),
      orgId,
      entryId,
      input.role,
      input.sourceId ?? "",
      input.size,
      input.sha256,
      JSON.stringify(input.chunks),
      Date.now(),
      entryId,
      orgId,
      jobId,
      orgId,
    )
    .run();
  const [row] = await ctx.db
    .select()
    .from(mailImportObject)
    .where(
      and(
        eq(mailImportObject.organizationId, orgId),
        eq(mailImportObject.entryId, entryId),
        eq(mailImportObject.role, input.role),
        eq(mailImportObject.sourceId, input.sourceId ?? ""),
      ),
    )
    .limit(1);
  if (!row || JSON.stringify(declaration(row)) !== JSON.stringify(input)) throw conflict();
  return receipt(row);
}
export async function readObject(
  env: AppBindings,
  orgId: string,
  jobId: string,
  entryId: string,
  objectId: string,
) {
  const ctx = await context(env, orgId, jobId, entryId);
  return receipt(await ownedObject(ctx, orgId, objectId));
}
export async function uploadObjectChunk(
  env: AppBindings,
  orgId: string,
  jobId: string,
  entryId: string,
  objectId: string,
  index: number,
  bytes: Uint8Array,
) {
  const ctx = await context(env, orgId, jobId, entryId),
    object = await ownedObject(ctx, orgId, objectId);
  writable(ctx);
  const expected = declaration(object).chunks[index - 1];
  if (
    !Number.isSafeInteger(index) ||
    index < 1 ||
    !expected ||
    bytes.length !== expected.size ||
    archiveSha256(bytes) !== expected.sha256
  )
    throw invalid();
  if (object.state === "ready" || object.state === "sealing") {
    if (Math.floor(object.receivedMask / 2 ** (index - 1)) % 2 !== 1) throw conflict();
    return receipt(object);
  }
  await assertStorageAvailable(env, orgId, bytes.length);
  const key = importChunkKey(object.id, index),
    bucket = fileBucket(env);
  try {
    // Exact hash-checked bytes are the only permitted value for this key. CAS
    // repairs a corrupt private chunk without overwriting an intervening repair.
    const previous = await bucket.head(key);
    await bucket.put(key, bytes, {
      sha256: expected.sha256,
      onlyIf: previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: "*" },
      customMetadata: workspaceObject(orgId),
    });
  } catch {
    /* An ambiguous PUT is accepted only with positive byte evidence. */
  }
  await verifiedBytes(env, key, expected.size, expected.sha256);
  await sourceMappingExecutionStatement(
    env,
    ctx.mapping,
    `UPDATE mail_import_object SET received_mask=received_mask | ?
    WHERE id=? AND organization_id=? AND entry_id=? AND state IN ('uploading','failed') AND EXISTS(
      SELECT 1 FROM mail_import_entry e JOIN mail_import_job j ON j.id=e.job_id WHERE e.id=? AND e.organization_id=? AND e.job_id=?
      AND e.state IN ('pending','failed') AND j.organization_id=? AND j.state='active' AND ${headSql(ctx, "j.id", "j.organization_id")})`,
  )
    .bind(2 ** (index - 1), objectId, orgId, entryId, entryId, orgId, jobId, orgId)
    .run();
  return receipt(await ownedObject(ctx, orgId, objectId));
}

async function commitReady(
  ctx: Context,
  env: AppBindings,
  orgId: string,
  object: ObjectRow,
  attemptId: string,
  head: R2Object,
) {
  // Both records change in one transaction, guarded by the current generation.
  await env.DB.batch([
    sourceMappingExecutionStatement(
      env,
      ctx.mapping,
      `UPDATE mail_import_object_attempt SET state='ready',etag=?,version=? WHERE id=? AND organization_id=? AND object_id=?
      AND EXISTS(SELECT 1 FROM mail_import_object o JOIN mail_import_entry e ON e.id=o.entry_id AND e.organization_id=o.organization_id
        JOIN mail_import_job j ON j.id=e.job_id AND j.organization_id=e.organization_id
        WHERE o.id=? AND o.organization_id=? AND o.entry_id=? AND o.current_attempt_id=? AND o.state IN ('sealing','failed')
        AND e.state IN ('pending','failed') AND j.state='active' AND ${headSql(ctx, "j.id", "j.organization_id")})`,
    ).bind(
      head.etag,
      head.version,
      attemptId,
      orgId,
      object.id,
      object.id,
      orgId,
      ctx.entry.id,
      attemptId,
    ),
    sourceMappingExecutionStatement(
      env,
      ctx.mapping,
      `UPDATE mail_import_object SET state='ready',lease_until=0 WHERE id=? AND organization_id=? AND entry_id=? AND current_attempt_id=? AND state IN ('sealing','failed')
      AND EXISTS(SELECT 1 FROM mail_import_object_attempt a WHERE a.id=? AND a.organization_id=? AND a.object_id=? AND a.state='ready')
      AND EXISTS(SELECT 1 FROM mail_import_entry e JOIN mail_import_job j ON j.id=e.job_id AND j.organization_id=e.organization_id
        WHERE e.id=? AND e.organization_id=? AND e.state IN ('pending','failed') AND j.state='active' AND ${headSql(ctx, "j.id", "j.organization_id")})`,
    ).bind(
      object.id,
      orgId,
      ctx.entry.id,
      attemptId,
      attemptId,
      orgId,
      object.id,
      ctx.entry.id,
      orgId,
    ),
  ]);
}
export async function sealObject(
  env: AppBindings,
  orgId: string,
  jobId: string,
  entryId: string,
  objectId: string,
) {
  const ctx = await context(env, orgId, jobId, entryId);
  writable(ctx);
  let object = await ownedObject(ctx, orgId, objectId);
  const input = declaration(object),
    bucket = fileBucket(env);
  if (object.state === "ready") {
    await readyAttempt(ctx, orgId, object);
    return receipt(object);
  }
  if (object.receivedMask !== 2 ** input.chunks.length - 1) throw conflict();
  // A lost completion/SQL reply can be reconciled from the current generation's
  // exact private bytes. A merely absent key never proves a failed upload.
  if (object.currentAttemptId) {
    const [previous] = await ctx.db
      .select()
      .from(mailImportObjectAttempt)
      .where(
        and(
          eq(mailImportObjectAttempt.organizationId, orgId),
          eq(mailImportObjectAttempt.objectId, object.id),
          eq(mailImportObjectAttempt.id, object.currentAttemptId),
        ),
      )
      .limit(1);
    if (!previous) throw unavailable();
    if (await bucket.head(previous.objectKey)) {
      let checked: Awaited<ReturnType<typeof verifiedBytes>> | undefined;
      try {
        checked = await verifiedBytes(env, previous.objectKey, input.size, input.sha256);
      } catch {
        if (object.state === "sealing" && object.leaseUntil > Date.now()) throw unavailable();
      }
      if (checked) {
        await commitReady(ctx, env, orgId, object, previous.id, checked.head);
        object = await ownedObject(ctx, orgId, objectId);
        if (object.state === "ready") return receipt(object);
      }
    }
    if (object.state === "sealing" && object.leaseUntil > Date.now()) throw conflict();
  }
  const attemptId = crypto.randomUUID(),
    key = `mail-import-v2/sealed/${object.id}/${attemptId}`,
    now = Date.now();
  await env.DB.batch([
    sourceMappingExecutionStatement(
      env,
      ctx.mapping,
      `UPDATE mail_import_object SET state='sealing',current_attempt_id=?,lease_until=?
      WHERE id=? AND organization_id=? AND entry_id=? AND received_mask=? AND (state IN ('uploading','failed') OR (state='sealing' AND lease_until<=?))
      AND EXISTS(SELECT 1 FROM mail_import_entry e JOIN mail_import_job j ON j.id=e.job_id WHERE e.id=? AND e.organization_id=? AND e.job_id=? AND e.state IN ('pending','failed') AND j.organization_id=? AND j.state='active' AND ${headSql(ctx, "j.id", "j.organization_id")})`,
    ).bind(
      attemptId,
      now + LEASE_MS,
      objectId,
      orgId,
      entryId,
      2 ** input.chunks.length - 1,
      now,
      entryId,
      orgId,
      jobId,
      orgId,
    ),
    sourceMappingExecutionStatement(
      env,
      ctx.mapping,
      `INSERT INTO mail_import_object_attempt(id,organization_id,object_id,object_key,created_at)
      SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mail_import_object WHERE id=? AND organization_id=? AND entry_id=? AND current_attempt_id=? AND state='sealing' AND ${headSql(ctx, "(SELECT e.job_id FROM mail_import_entry e WHERE e.id=mail_import_object.entry_id AND e.organization_id=mail_import_object.organization_id)", "mail_import_object.organization_id")})`,
    ).bind(attemptId, orgId, objectId, key, now, objectId, orgId, ctx.entry.id, attemptId),
  ]);
  object = await ownedObject(ctx, orgId, objectId);
  if (object.currentAttemptId !== attemptId || object.state !== "sealing") throw conflict();
  let upload: R2MultipartUpload | undefined;
  const hash = new ArchiveSha256();
  try {
    if (input.size === 0) {
      if (hash.digest() !== input.sha256) throw invalid();
      await bucket.put(key, new Uint8Array(), {
        sha256: input.sha256,
        customMetadata: workspaceObject(orgId),
      });
    } else {
      upload = await bucket.createMultipartUpload(key, {
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: workspaceObject(orgId),
      });
      await ctx.db
        .update(mailImportObjectAttempt)
        .set({ uploadId: upload.uploadId })
        .where(
          and(
            eq(mailImportObjectAttempt.id, attemptId),
            eq(mailImportObjectAttempt.objectId, objectId),
            fixedObjectEntryCondition(ctx, objectId),
            eq(mailImportObjectAttempt.organizationId, orgId),
            headCondition(ctx, jobId, orgId),
          ),
        );
      const parts: R2UploadedPart[] = [];
      let part = new Uint8Array(Math.min(PART_BYTES, input.size)),
        filled = 0;
      for (let i = 0; i < input.chunks.length; i++) {
        const expected = input.chunks[i]!,
          checked = await verifiedBytes(
            env,
            importChunkKey(objectId, i + 1),
            expected.size,
            expected.sha256,
            true,
          ),
          bytes = checked.bytes!;
        hash.update(bytes);
        let offset = 0;
        while (offset < bytes.length) {
          const take = Math.min(bytes.length - offset, part.length - filled);
          part.set(bytes.subarray(offset, offset + take), filled);
          offset += take;
          filled += take;
          if (filled === part.length) {
            const claimed = await sourceMappingExecutionStatement(
              env,
              ctx.mapping,
              `UPDATE mail_import_object SET lease_until=? WHERE id=? AND organization_id=? AND entry_id=? AND current_attempt_id=? AND state='sealing' AND ${headSql(ctx, "(SELECT e.job_id FROM mail_import_entry e WHERE e.id=mail_import_object.entry_id AND e.organization_id=mail_import_object.organization_id)", "mail_import_object.organization_id")} RETURNING id`,
            )
              .bind(Date.now() + LEASE_MS, objectId, orgId, ctx.entry.id, attemptId)
              .first();
            if (!claimed) throw conflict();
            parts.push(await upload.uploadPart(parts.length + 1, part));
            const remaining = input.size - parts.length * PART_BYTES;
            part = new Uint8Array(Math.max(0, Math.min(PART_BYTES, remaining)));
            filled = 0;
          }
        }
      }
      if (filled !== 0 || hash.digest() !== input.sha256) throw invalid();
      await upload.complete(parts);
    }
    const checked = await verifiedBytes(env, key, input.size, input.sha256);
    await commitReady(ctx, env, orgId, object, attemptId, checked.head);
    const ready = await ownedObject(ctx, orgId, objectId);
    if (ready.currentAttemptId !== attemptId || ready.state !== "ready") throw conflict();
    return receipt(ready);
  } catch (error) {
    // Never erase a positive receipt after an ambiguous DB response.
    const current = await ownedObject(ctx, orgId, objectId);
    if (current.state === "ready") {
      if (current.currentAttemptId !== attemptId)
        await ctx.db
          .update(mailImportObjectAttempt)
          .set({ state: "unknown" })
          .where(
            and(
              eq(mailImportObjectAttempt.id, attemptId),
              eq(mailImportObjectAttempt.organizationId, orgId),
              eq(mailImportObjectAttempt.objectId, objectId),
              fixedObjectEntryCondition(ctx, objectId),
              eq(mailImportObjectAttempt.state, "sealing"),
              headCondition(ctx, jobId, orgId),
            ),
          );
      return receipt(current);
    }
    // R2 completion can succeed even if its response is lost. Recover only
    // this generation's complete, independently hashed object before aborting.
    try {
      if (await bucket.head(key)) {
        const checked = await verifiedBytes(env, key, input.size, input.sha256);
        await commitReady(ctx, env, orgId, object, attemptId, checked.head);
        const recovered = await ownedObject(ctx, orgId, objectId);
        if (recovered.currentAttemptId === attemptId && recovered.state === "ready")
          return receipt(recovered);
      }
    } catch {
      /* Retain the attempt; absence or a read failure is not a receipt. */
    }
    let state: "failed" | "unknown" = "unknown";
    if (upload) {
      try {
        await upload.abort();
        state = "failed";
      } catch {
        /* Completion may already have happened. */
      }
    }
    await ctx.db
      .update(mailImportObjectAttempt)
      .set({ state })
      .where(
        and(
          eq(mailImportObjectAttempt.id, attemptId),
          eq(mailImportObjectAttempt.organizationId, orgId),
          eq(mailImportObjectAttempt.objectId, objectId),
          fixedObjectEntryCondition(ctx, objectId),
          eq(mailImportObjectAttempt.state, "sealing"),
          headCondition(ctx, jobId, orgId),
        ),
      );
    // Unknown completion keeps its generation claim until reconciliation or
    // lease expiry. A positively aborted attempt is immediately retryable.
    if (state === "failed")
      await ctx.db
        .update(mailImportObject)
        .set({ state: "failed", leaseUntil: 0 })
        .where(
          and(
            eq(mailImportObject.id, objectId),
            eq(mailImportObject.organizationId, orgId),
            eq(mailImportObject.entryId, ctx.entry.id),
            eq(mailImportObject.currentAttemptId, attemptId),
            eq(mailImportObject.state, "sealing"),
            headCondition(ctx, jobId, orgId),
          ),
        );
    if (error instanceof HTTPException && error.status < 500) throw error;
    throw unavailable();
  } finally {
    hash.destroy();
  }
}
