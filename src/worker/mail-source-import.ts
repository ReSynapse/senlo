/** Private raw-source evidence. Source verification never publishes mail or
 * dispatches an integration. All keys are generated from owned server IDs. */
import { assertStorageAvailable } from "./storage-quota.ts";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import * as c from "../core/contracts/mail-source-import.ts";
import { archiveSha256, ARCHIVE_CHUNK_BYTES } from "../core/archive-hash.ts";
import { archivePathKey } from "../core/archive-selection.ts";
import { encodeArchiveMetadata } from "../core/archive-metadata.ts";
import { ArchiveBlockSha256, archiveBlockSha256State } from "../core/archive-block-sha256.ts";
import { ARCHIVE_V2_INVENTORY_START, archiveV2InventoryNext } from "../core/portable-v2-state.ts";
import { createDb } from "./db/client.ts";
import { mailbox, mailSourceJob, mailSourceFile, mailSourcePart } from "./db/schema/index.ts";
import { fileBucket } from "./attachments.ts";
import { workspaceObject } from "./object-encryption.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";
import { decodeSourceFileBatch } from "../core/source-file-batch.ts";
import { sourceFolderMapping } from "../core/source-folder-mapping.ts";
type Job = typeof mailSourceJob.$inferSelect;
type File = typeof mailSourceFile.$inferSelect;
type Part = typeof mailSourcePart.$inferSelect;
const missing = () => new HTTPException(404, { message: "Source journal or file not found." }),
  conflict = () =>
    new HTTPException(409, {
      message:
        "Source progress changed or is incomplete. Refresh the same journal before resuming.",
    }),
  invalid = () =>
    new HTTPException(422, { message: "Source declaration, bytes or inventory are inconsistent." }),
  unavailable = () =>
    new HTTPException(503, {
      message:
        "Source bytes or progress could not be verified. Keep the same journal and original archive.",
    });
const root = (job: Job) => c.sourceImportRoot.parse(JSON.parse(job.root));
export function sourceJobFolderMapping(job: Pick<Job, "folderMapping">) {
  if (job.folderMapping === null) return undefined;
  if (job.folderMapping.length > 4096) throw invalid();
  try {
    const mapping = sourceFolderMapping.parse(JSON.parse(job.folderMapping));
    if (JSON.stringify(mapping) !== job.folderMapping) throw invalid();
    return mapping;
  } catch {
    throw invalid();
  }
}
const jobInput = (job: Job) => ({
  id: job.id,
  mailboxId: job.mailboxId,
  name: job.name,
  format: "senlo-source-import-v2" as const,
  root: root(job),
  ...(job.folderMapping === null ? {} : { folderMapping: sourceJobFolderMapping(job) }),
});
const jobReceipt = (job: Job) =>
  c.sourceImportJob.parse({
    ...jobInput(job),
    state: job.state,
    verifiedFiles: job.verifiedFiles,
    verifiedBytes: job.verifiedBytes,
    createdAt: job.createdAt,
    items: {
      state: job.itemsState,
      verifiedCount: job.verifiedItems,
      readyCount: job.readyItems,
      rejectedCount: job.rejectedItems,
    },
  });
const filePath = (file: File) => c.sourceFileInput.shape.path.parse(JSON.parse(file.path));
const fileInput = (file: File) => ({
  ordinal: file.ordinal,
  path: filePath(file),
  size: file.size,
  sha256: file.sha256,
  lastModified: file.lastModified,
});
const fileReceipt = (file: File) =>
  c.sourceFileReceipt.parse({
    ...fileInput(file),
    id: file.id,
    chunks: file.chunks,
    state: file.state,
    verifiedChunks: file.verifiedChunks,
    reason: file.reason,
  });
function partDeclaration(part: Part) {
  return c.sourcePartInput.parse({ index: part.index, chunks: JSON.parse(part.chunks) });
}
function partReceipt(part: Part) {
  const declaration = partDeclaration(part);
  return c.sourcePartReceipt.parse({
    ...declaration,
    id: part.id,
    receivedChunks: declaration.chunks.flatMap((_, index) =>
      Math.floor(part.receivedMask / 2 ** index) % 2 === 1 ? [index] : [],
    ),
  });
}
export const sourceChunkKey = (partId: string, index: number) => `mail-source/${partId}/${index}`;
export async function ownedSourceJob(env: AppBindings, orgId: string, id: string) {
  assertLiveService(env);
  const db = createDb(env.DB),
    [found] = await db
      .select({ job: mailSourceJob })
      .from(mailSourceJob)
      .innerJoin(
        mailbox,
        and(eq(mailbox.id, mailSourceJob.mailboxId), eq(mailbox.organizationId, orgId)),
      )
      .where(and(eq(mailSourceJob.id, id), eq(mailSourceJob.organizationId, orgId)))
      .limit(1);
  if (!found) throw missing();
  return found.job;
}
const ownedJob = ownedSourceJob;
async function context(env: AppBindings, orgId: string, jobId: string, fileId: string) {
  const job = await ownedJob(env, orgId, jobId),
    db = createDb(env.DB),
    [file] = await db
      .select()
      .from(mailSourceFile)
      .where(
        and(
          eq(mailSourceFile.id, fileId),
          eq(mailSourceFile.jobId, jobId),
          eq(mailSourceFile.organizationId, orgId),
        ),
      )
      .limit(1);
  if (!file) throw missing();
  return { db, job, file };
}
async function ownedPart(
  env: AppBindings,
  orgId: string,
  jobId: string,
  fileId: string,
  index: number,
) {
  const ctx = await context(env, orgId, jobId, fileId),
    [part] = await ctx.db
      .select()
      .from(mailSourcePart)
      .where(
        and(
          eq(mailSourcePart.organizationId, orgId),
          eq(mailSourcePart.fileId, fileId),
          eq(mailSourcePart.index, index),
        ),
      )
      .limit(1);
  if (!part) throw missing();
  return { ...ctx, part };
}
export async function beginSourceImport(
  env: AppBindings,
  orgId: string,
  input: c.SourceImportInput,
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    [box] = await db
      .select({ id: mailbox.id })
      .from(mailbox)
      .where(and(eq(mailbox.id, input.mailboxId), eq(mailbox.organizationId, orgId)))
      .limit(1);
  if (!box) throw missing();
  let failed = false;
  try {
    await db
      .insert(mailSourceJob)
      .values({
        id: input.id,
        organizationId: orgId,
        mailboxId: input.mailboxId,
        name: input.name,
        root: JSON.stringify(input.root),
        folderMapping:
          input.folderMapping === undefined ? null : JSON.stringify(input.folderMapping),
        inventoryHash: ARCHIVE_V2_INVENTORY_START,
        createdAt: new Date().toISOString(),
      })
      .onConflictDoNothing();
  } catch {
    failed = true;
  }
  let job: Job;
  try {
    job = await ownedJob(env, orgId, input.id);
  } catch (error) {
    if (failed) throw unavailable();
    throw error;
  }
  if (JSON.stringify(jobInput(job)) !== JSON.stringify(input)) throw conflict();
  return jobReceipt(job);
}
export async function readSourceJob(env: AppBindings, orgId: string, id: string) {
  return jobReceipt(await ownedJob(env, orgId, id));
}
export async function listSourceJobs(env: AppBindings, orgId: string, cursor?: string) {
  assertLiveService(env);
  if (cursor) await ownedJob(env, orgId, cursor);
  const rows = await createDb(env.DB)
    .select({ job: mailSourceJob })
    .from(mailSourceJob)
    .innerJoin(
      mailbox,
      and(eq(mailbox.id, mailSourceJob.mailboxId), eq(mailbox.organizationId, orgId)),
    )
    .where(
      and(
        eq(mailSourceJob.organizationId, orgId),
        cursor ? gt(mailSourceJob.id, cursor) : undefined,
      ),
    )
    .orderBy(asc(mailSourceJob.id))
    .limit(6);
  return {
    jobs: rows.slice(0, 5).map(({ job }) => jobReceipt(job)),
    nextCursor: rows.length > 5 ? rows[4]!.job.id : null,
  };
}
export async function registerSourceFile(
  env: AppBindings,
  orgId: string,
  jobId: string,
  input: c.SourceFileInput,
) {
  const job = await ownedJob(env, orgId, jobId),
    plan = root(job),
    db = createDb(env.DB);
  if (
    input.ordinal >= plan.sourceFileCount ||
    input.size > plan.sourceBytes ||
    (input.size === 0 && input.sha256 !== archiveSha256(new Uint8Array()))
  )
    throw invalid();
  let failed = false;
  try {
    await db.run(sql`INSERT INTO mail_source_file(id,organization_id,job_id,ordinal,path,path_key,size,sha256,last_modified,chunks,state,verified_chunks,created_at)
      SELECT ${crypto.randomUUID()},${orgId},${jobId},${input.ordinal},${JSON.stringify(input.path)},${archivePathKey(input.path)},${input.size},${input.sha256},${input.lastModified},${Math.ceil(input.size / ARCHIVE_CHUNK_BYTES)},${input.size === 0 ? "verified" : "uploading"},0,${new Date().toISOString()}
      WHERE EXISTS(SELECT 1 FROM mail_source_job j JOIN mailbox b ON b.id=j.mailbox_id AND b.organization_id=j.organization_id WHERE j.id=${jobId} AND j.organization_id=${orgId} AND j.state='staging') ON CONFLICT DO NOTHING`);
  } catch {
    failed = true;
  }
  const [file] = await db
    .select()
    .from(mailSourceFile)
    .where(
      and(
        eq(mailSourceFile.jobId, jobId),
        eq(mailSourceFile.organizationId, orgId),
        eq(mailSourceFile.ordinal, input.ordinal),
      ),
    )
    .limit(1);
  if (!file) throw failed ? unavailable() : conflict();
  if (JSON.stringify(fileInput(file)) !== JSON.stringify(input)) throw conflict();
  return fileReceipt(file);
}
export async function describeSourceFile(
  env: AppBindings,
  orgId: string,
  jobId: string,
  fileId: string,
) {
  return fileReceipt((await context(env, orgId, jobId, fileId)).file);
}
/** A bounded transport composes the existing immutable journal operations.
 * Validation covers the complete envelope before any mutation. Stage can commit
 * a prefix; inspect returns positive same-identity receipts for explicit resume. */
export async function batchSourceFiles(
  env: AppBindings,
  orgId: string,
  jobId: string,
  input: Uint8Array,
) {
  const job = await ownedJob(env, orgId, jobId);
  let batch: ReturnType<typeof decodeSourceFileBatch>;
  try {
    batch = decodeSourceFileBatch(input);
  } catch {
    throw invalid();
  }
  const plan = root(job);
  if (
    batch.files.some(
      (file) =>
        file.ordinal >= plan.sourceFileCount ||
        file.size > plan.sourceBytes ||
        (file.size === 0 && file.sha256 !== archiveSha256(new Uint8Array())),
    )
  )
    throw invalid();
  const db = createDb(env.DB),
    files: (ReturnType<typeof fileReceipt> | null)[] = [];
  for (const declaration of batch.files) {
    const [saved] = await db
      .select()
      .from(mailSourceFile)
      .where(
        and(
          eq(mailSourceFile.organizationId, orgId),
          eq(mailSourceFile.jobId, jobId),
          eq(mailSourceFile.ordinal, declaration.ordinal),
        ),
      )
      .limit(1);
    if (saved && JSON.stringify(fileInput(saved)) !== JSON.stringify(declaration)) throw conflict();
    files.push(saved ? fileReceipt(saved) : null);
  }
  if (batch.mode === "inspect") return { files };
  for (let i = 0; i < batch.files.length; i++) {
    assertLiveService(env);
    const declaration = batch.files[i]!,
      bytes = batch.bytes[i]!;
    let file = files[i] ?? (await registerSourceFile(env, orgId, jobId, declaration));
    if (file.state === "failed") throw conflict();
    if (file.state !== "verified") {
      const part = await reserveSourcePart(env, orgId, jobId, file.id, {
        index: 0,
        chunks: [{ size: bytes.length, sha256: declaration.sha256 }],
      });
      if (!part.receivedChunks.includes(0))
        await uploadSourceChunk(env, orgId, jobId, file.id, 0, 0, bytes);
      file = await verifySourceFile(env, orgId, jobId, file.id);
    }
    if (file.state !== "verified") throw unavailable();
    files[i] = file;
  }
  return { files };
}
export async function listSourceFiles(
  env: AppBindings,
  orgId: string,
  jobId: string,
  after?: number,
) {
  await ownedJob(env, orgId, jobId);
  const files = await createDb(env.DB)
    .select()
    .from(mailSourceFile)
    .where(
      and(
        eq(mailSourceFile.organizationId, orgId),
        eq(mailSourceFile.jobId, jobId),
        after === undefined ? undefined : gt(mailSourceFile.ordinal, after),
      ),
    )
    .orderBy(asc(mailSourceFile.ordinal))
    .limit(c.SOURCE_IMPORT_LIMITS.page + 1);
  return {
    files: files.slice(0, c.SOURCE_IMPORT_LIMITS.page).map((file) => {
      const { path, ...rest } = fileReceipt(file);
      return { ...rest, filename: path.slice(0, 500), pathShortened: path.length > 500 };
    }),
    nextOrdinal:
      files.length > c.SOURCE_IMPORT_LIMITS.page
        ? files[c.SOURCE_IMPORT_LIMITS.page - 1]!.ordinal
        : null,
  };
}
export async function reserveSourcePart(
  env: AppBindings,
  orgId: string,
  jobId: string,
  fileId: string,
  input: c.SourcePartInput,
) {
  const ctx = await context(env, orgId, jobId, fileId),
    first = input.index * c.SOURCE_IMPORT_LIMITS.chunksPerPart;
  if (
    !Number.isSafeInteger(first) ||
    first >= ctx.file.chunks ||
    input.chunks.length !== Math.min(32, ctx.file.chunks - first) ||
    input.chunks.some(
      (part, index) =>
        part.size !==
        Math.min(ARCHIVE_CHUNK_BYTES, ctx.file.size - (first + index) * ARCHIVE_CHUNK_BYTES),
    )
  )
    throw invalid();
  let failed = false;
  try {
    await ctx.db
      .run(sql`INSERT INTO mail_source_part(id,organization_id,file_id,part_index,chunks,received_mask,created_at)
      SELECT ${crypto.randomUUID()},${orgId},${fileId},${input.index},${JSON.stringify(input.chunks)},0,${new Date().toISOString()}
      WHERE EXISTS(SELECT 1 FROM mail_source_file f JOIN mail_source_job j ON j.id=f.job_id AND j.organization_id=f.organization_id WHERE f.id=${fileId} AND f.organization_id=${orgId} AND f.job_id=${jobId} AND f.state IN ('uploading','verifying') AND j.state='staging') ON CONFLICT DO NOTHING`);
  } catch {
    failed = true;
  }
  let part: Part;
  try {
    part = (await ownedPart(env, orgId, jobId, fileId, input.index)).part;
  } catch (error) {
    if (failed) throw unavailable();
    throw error;
  }
  if (JSON.stringify(partDeclaration(part)) !== JSON.stringify(input)) throw conflict();
  return partReceipt(part);
}
async function chunkBytes(env: AppBindings, part: Part, index: number) {
  const expected = partDeclaration(part).chunks[index];
  if (!expected || Math.floor(part.receivedMask / 2 ** index) % 2 !== 1) throw conflict();
  const object = await fileBucket(env).get(sourceChunkKey(part.id, index));
  if (!object || object.size !== expected.size || object.size > ARCHIVE_CHUNK_BYTES)
    throw unavailable();
  const bytes = new Uint8Array(await object.arrayBuffer());
  assertLiveService(env);
  if (bytes.length !== expected.size || archiveSha256(bytes) !== expected.sha256)
    throw unavailable();
  return bytes;
}
export async function uploadSourceChunk(
  env: AppBindings,
  orgId: string,
  jobId: string,
  fileId: string,
  partIndex: number,
  index: number,
  input: Uint8Array,
) {
  const ctx = await ownedPart(env, orgId, jobId, fileId, partIndex),
    expected = partDeclaration(ctx.part).chunks[index];
  if (!expected || input.length !== expected.size || archiveSha256(input) !== expected.sha256)
    throw invalid();
  if (ctx.job.state !== "staging" || !["uploading", "verifying"].includes(ctx.file.state)) {
    await chunkBytes(env, ctx.part, index);
    return partReceipt(ctx.part);
  }
  await assertStorageAvailable(env, orgId, input.length);
  const bucket = fileBucket(env),
    key = sourceChunkKey(ctx.part.id, index);
  try {
    const previous = await bucket.head(key);
    assertLiveService(env);
    await bucket.put(key, new Uint8Array(input), {
      sha256: expected.sha256,
      onlyIf: previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: "*" },
      customMetadata: workspaceObject(orgId),
    });
  } catch {
    /* Positive actual bytes, never a lost reply alone, authorize receipt. */
  }
  // Check before the SQL receipt exists, using the immutable declaration.
  await chunkBytes(
    env,
    {
      ...ctx.part,
      receivedMask:
        ctx.part.receivedMask +
        (Math.floor(ctx.part.receivedMask / 2 ** index) % 2 === 1 ? 0 : 2 ** index),
    },
    index,
  );
  let failed = false;
  try {
    assertLiveService(env);
    await ctx.db
      .run(sql`UPDATE mail_source_part SET received_mask=received_mask | ${2 ** index} WHERE id=${ctx.part.id} AND organization_id=${orgId} AND file_id=${fileId}
      AND EXISTS(SELECT 1 FROM mail_source_file f JOIN mail_source_job j ON j.id=f.job_id AND j.organization_id=f.organization_id WHERE f.id=${fileId} AND f.organization_id=${orgId} AND f.job_id=${jobId} AND f.state IN ('uploading','verifying') AND j.state='staging')`);
  } catch {
    failed = true;
  }
  const current = (await ownedPart(env, orgId, jobId, fileId, partIndex)).part;
  if (Math.floor(current.receivedMask / 2 ** index) % 2 !== 1)
    throw failed ? unavailable() : conflict();
  return partReceipt(current);
}
export async function downloadSourceChunk(
  env: AppBindings,
  orgId: string,
  jobId: string,
  fileId: string,
  partIndex: number,
  index: number,
) {
  return chunkBytes(env, (await ownedPart(env, orgId, jobId, fileId, partIndex)).part, index);
}
export async function verifySourceFile(
  env: AppBindings,
  orgId: string,
  jobId: string,
  fileId: string,
) {
  const ctx = await context(env, orgId, jobId, fileId);
  if (ctx.file.state === "verified" || ctx.file.state === "failed") return fileReceipt(ctx.file);
  if (ctx.job.state !== "staging") throw conflict();
  const saved = ctx.file.hashState
    ? archiveBlockSha256State.parse(JSON.parse(ctx.file.hashState))
    : undefined;
  if (
    ctx.file.verifiedChunks < 0 ||
    ctx.file.verifiedChunks >= ctx.file.chunks ||
    (saved?.bytes ?? 0) !== ctx.file.verifiedChunks * ARCHIVE_CHUNK_BYTES ||
    (ctx.file.verifiedChunks > 0 && !saved)
  )
    throw unavailable();
  const hash = new ArchiveBlockSha256(saved),
    end = Math.min(
      ctx.file.chunks,
      ctx.file.verifiedChunks + c.SOURCE_IMPORT_LIMITS.verificationChunks,
    );
  let state: File["state"] = "verifying",
    hashState: string | null = null;
  try {
    let part: Part | undefined;
    for (let index = ctx.file.verifiedChunks; index < end; index++) {
      const partIndex = Math.floor(index / 32);
      if (part?.index !== partIndex)
        part = (await ownedPart(env, orgId, jobId, fileId, partIndex)).part;
      hash.update(await chunkBytes(env, part, index % 32));
    }
    if (end === ctx.file.chunks) state = hash.digest() === ctx.file.sha256 ? "verified" : "failed";
    else hashState = JSON.stringify(hash.checkpoint());
  } finally {
    hash.destroy();
  }
  let failed = false;
  try {
    assertLiveService(env);
    await ctx.db
      .run(sql`UPDATE mail_source_file SET state=${state},verified_chunks=${end},hash_state=${hashState},reason=${state === "failed" ? "hash_mismatch" : null}
      WHERE id=${fileId} AND organization_id=${orgId} AND job_id=${jobId} AND state IN ('uploading','verifying') AND verified_chunks=${ctx.file.verifiedChunks} AND hash_state IS ${ctx.file.hashState}
      AND EXISTS(SELECT 1 FROM mail_source_job WHERE id=${jobId} AND organization_id=${orgId} AND state='staging')`);
  } catch {
    failed = true;
  }
  const current = (await context(env, orgId, jobId, fileId)).file;
  if (current.verifiedChunks < end) throw failed ? unavailable() : conflict();
  return fileReceipt(current);
}
export async function verifySourceImport(env: AppBindings, orgId: string, jobId: string) {
  const job = await ownedJob(env, orgId, jobId),
    plan = root(job),
    db = createDb(env.DB);
  if (job.state === "source_verified") return jobReceipt(job);
  const files = await db
    .select()
    .from(mailSourceFile)
    .where(
      and(
        eq(mailSourceFile.jobId, jobId),
        eq(mailSourceFile.organizationId, orgId),
        sql`${mailSourceFile.ordinal} >= ${job.verifiedFiles}`,
      ),
    )
    .orderBy(asc(mailSourceFile.ordinal))
    .limit(c.SOURCE_IMPORT_LIMITS.page);
  if (!files.length) throw conflict();
  let digest = job.inventoryHash,
    bytes = job.verifiedBytes,
    last = job.lastPathKey;
  for (const [index, file] of files.entries()) {
    if (
      file.ordinal !== job.verifiedFiles + index ||
      file.state !== "verified" ||
      file.verifiedChunks !== file.chunks ||
      (last !== null && file.pathKey <= last) ||
      archivePathKey(filePath(file)) !== file.pathKey
    )
      throw conflict();
    const packet = encodeArchiveMetadata(
      {
        path: filePath(file),
        size: file.size,
        sha256: file.sha256,
        chunks: file.chunks,
        lastModified: file.lastModified,
      },
      256 * 1024,
    );
    digest = archiveV2InventoryNext(digest, file.pathKey, archiveSha256(packet));
    bytes += file.size;
    last = file.pathKey;
    if (!Number.isSafeInteger(bytes) || bytes > plan.sourceBytes) throw invalid();
  }
  const verifiedFiles = job.verifiedFiles + files.length,
    complete = verifiedFiles === plan.sourceFileCount;
  if (
    verifiedFiles > plan.sourceFileCount ||
    (complete && (bytes !== plan.sourceBytes || digest !== plan.sourceFilesSha256))
  )
    throw invalid();
  if (complete && plan.labels) {
    const [labels] = await db
      .select()
      .from(mailSourceFile)
      .where(
        and(
          eq(mailSourceFile.jobId, jobId),
          eq(mailSourceFile.organizationId, orgId),
          eq(mailSourceFile.pathKey, plan.labels.pathSha256),
        ),
      )
      .limit(1);
    if (
      !labels ||
      labels.state !== "verified" ||
      labels.sha256 !== plan.labels.sha256 ||
      labels.size !== plan.labels.size
    )
      throw invalid();
  }
  let failed = false;
  try {
    assertLiveService(env);
    await db.run(sql`UPDATE mail_source_job SET verified_files=${verifiedFiles},verified_bytes=${bytes},inventory_hash=${digest},last_path_key=${last},state=${complete ? "source_verified" : "staging"}
      WHERE id=${jobId} AND organization_id=${orgId} AND state='staging' AND verified_files=${job.verifiedFiles} AND verified_bytes=${job.verifiedBytes} AND inventory_hash=${job.inventoryHash} AND last_path_key IS ${job.lastPathKey}
      AND NOT EXISTS(SELECT 1 FROM mail_source_file f WHERE f.job_id=${jobId} AND f.organization_id=${orgId} AND f.ordinal>=${job.verifiedFiles} AND f.ordinal<${verifiedFiles} AND f.state!='verified')`);
  } catch {
    failed = true;
  }
  const current = await ownedJob(env, orgId, jobId);
  if (current.verifiedFiles < verifiedFiles) throw failed ? unavailable() : conflict();
  return jobReceipt(current);
}
