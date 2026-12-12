/** Independent retained-file primitives for mapping verification. A container
 * witness proves an owned raw file/descendant, not that a particular message
 * matches, nor a verified catalog, rule winner or publication approval. */
import { and, asc, eq, gte, lt } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { ARCHIVE_CHUNK_BYTES } from "../core/archive-hash.ts";
import { archivePathKey } from "../core/archive-selection.ts";
import { encodeArchiveMetadata } from "../core/archive-metadata.ts";
import {
  importMappingSource,
  type ImportMappingSource,
  type ImportMappingCatalogRecord,
} from "../core/contracts/import-mapping.ts";
import { sourceImportRoot, sourceFileReceipt } from "../core/contracts/mail-source-import.ts";
import { checkImportMappingCatalogRecord } from "../core/import-mapping-manifest.ts";
import { bindImportMappingSourceRoot } from "../core/import-mapping-source.ts";
import { createDb } from "./db/client.ts";
import { mailSourceFile } from "./db/schema/index.ts";
import { ownedSourceJob, downloadSourceChunk } from "./mail-source-import.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";

export const MAPPING_SOURCE_READ_BYTES = 128 * 1024;
type File = typeof mailSourceFile.$inferSelect;
const missing = () => new HTTPException(404, { message: "Mapping source file not found." }),
  invalid = () =>
    new HTTPException(422, { message: "Mapping source witness or range is invalid." }),
  conflict = () =>
    new HTTPException(409, { message: "Original mapping source proof is incomplete or changed." });
function active(env: AppBindings, signal?: AbortSignal) {
  assertLiveService(env);
  if (signal?.aborted)
    throw Object.assign(new Error("Mapping source inspection stopped."), { name: "AbortError" });
}
/** Every invocation rechecks current owned source/mailbox and the complete
 * original root binding. A cached local source string never grants authority. */
export async function readOwnedMappingSource(
  env: AppBindings,
  org: string,
  sourceId: string,
  value: ImportMappingSource,
) {
  const source = importMappingSource.parse(value),
    job = await ownedSourceJob(env, org, sourceId),
    root = sourceImportRoot.parse(JSON.parse(job.root));
  if (
    source.kind !== "source-v2" ||
    job.state !== "source_verified" ||
    job.itemsState !== "verified" ||
    job.verifiedFiles !== root.sourceFileCount ||
    job.verifiedBytes !== root.sourceBytes ||
    job.inventoryHash !== root.sourceFilesSha256 ||
    job.verifiedItems !== root.totalCount ||
    job.readyItems !== root.readyCount ||
    job.rejectedItems !== root.rejectedCount ||
    job.itemsHash !== root.inventorySha256 ||
    bindImportMappingSourceRoot("source-v2", encodeArchiveMetadata(root, 16384)).rootSha256 !==
      source.rootSha256
  )
    throw conflict();
  return { job, root, source };
}
function fileReceipt(row: File) {
  let path: unknown;
  try {
    path = JSON.parse(row.path);
  } catch {
    throw conflict();
  }
  const result = sourceFileReceipt.safeParse({
    id: row.id,
    ordinal: row.ordinal,
    path,
    size: row.size,
    sha256: row.sha256,
    lastModified: row.lastModified,
    chunks: row.chunks,
    state: row.state,
    verifiedChunks: row.verifiedChunks,
    reason: row.reason,
  });
  if (
    !result.success ||
    result.data.state !== "verified" ||
    JSON.stringify(result.data.path) !== row.path ||
    archivePathKey(result.data.path) !== row.pathKey
  )
    throw conflict();
  return result.data;
}
export interface MappingSourceFileEvidence {
  sourceJournalId: string;
  source: ImportMappingSource;
  file: ReturnType<typeof fileReceipt>;
}
async function ownedFile(env: AppBindings, org: string, sourceId: string, id: string) {
  const [file] = await createDb(env.DB)
    .select()
    .from(mailSourceFile)
    .where(
      and(
        eq(mailSourceFile.id, id),
        eq(mailSourceFile.organizationId, org),
        eq(mailSourceFile.jobId, sourceId),
      ),
    )
    .limit(1);
  if (!file) throw missing();
  return fileReceipt(file);
}
/** Exact owned file evidence for private provider verification. The caller still
 * compares the independently selected provider tuple before reading any range. */
export async function readMappingSourceFile(
  env: AppBindings,
  org: string,
  sourceId: string,
  source: ImportMappingSource,
  fileId: string,
): Promise<MappingSourceFileEvidence> {
  const authority = await readOwnedMappingSource(env, org, sourceId, source);
  const file = await ownedFile(env, org, sourceId, fileId);
  return { sourceJournalId: sourceId, source: authority.source, file };
}
/** JSON TEXT is canonical and BINARY. Incrementing the final ASCII slash gives
 * a bounded prefix range even for quotes, escapes, Unicode and lone surrogates.
 * Empty root covers quoted paths. No LIKE/case folding or inventory scan. */
export function mappingSourceDirectoryRange(path: string) {
  const lower = path === "" ? '"' : JSON.stringify(path + "/").slice(0, -1);
  return {
    lower,
    upper: lower.slice(0, -1) + String.fromCharCode(lower.charCodeAt(lower.length - 1) + 1),
  };
}
export async function proveMappingSourceContainer(
  env: AppBindings,
  org: string,
  sourceId: string,
  source: ImportMappingSource,
  value: ImportMappingCatalogRecord,
): Promise<MappingSourceFileEvidence | null> {
  const authority = await readOwnedMappingSource(env, org, sourceId, source);
  let record: ImportMappingCatalogRecord;
  try {
    record = checkImportMappingCatalogRecord(authority.source, value);
  } catch {
    throw invalid();
  }
  if (
    record.selector.kind !== "source-container" ||
    !record.witness ||
    !("path" in record.witness) ||
    typeof record.witness.path !== "string"
  )
    throw invalid();
  const path = record.witness.path,
    selector = record.selector,
    db = createDb(env.DB);
  const where = [
    eq(mailSourceFile.organizationId, org),
    eq(mailSourceFile.jobId, sourceId),
    eq(mailSourceFile.state, "verified"),
  ];
  if (selector.mode === "exact-file") where.push(eq(mailSourceFile.pathKey, selector.pathSha256));
  else {
    const { lower, upper } = mappingSourceDirectoryRange(path);
    where.push(gte(mailSourceFile.path, lower), lt(mailSourceFile.path, upper));
  }
  const [row] = await db
    .select()
    .from(mailSourceFile)
    .where(and(...where))
    .orderBy(asc(mailSourceFile.path))
    .limit(1);
  if (!row) return null;
  const file = fileReceipt(row);
  if (
    selector.mode === "exact-file"
      ? file.path !== path
      : path !== "" && !file.path.startsWith(path + "/")
  )
    throw conflict();
  return { sourceJournalId: sourceId, source: authority.source, file };
}
/** The root selects exactly one original labels file. A client-provided filename
 * or digest alone cannot substitute another retained source file. */
export async function readMappingLabelsFile(
  env: AppBindings,
  org: string,
  sourceId: string,
  source: ImportMappingSource,
): Promise<MappingSourceFileEvidence> {
  const authority = await readOwnedMappingSource(env, org, sourceId, source),
    labels = authority.root.labels;
  if (authority.root.source !== "proton" || !labels) throw conflict();
  const [row] = await createDb(env.DB)
    .select()
    .from(mailSourceFile)
    .where(
      and(
        eq(mailSourceFile.organizationId, org),
        eq(mailSourceFile.jobId, sourceId),
        eq(mailSourceFile.pathKey, labels.pathSha256),
      ),
    )
    .limit(1);
  if (!row) throw missing();
  const file = fileReceipt(row);
  if (file.size !== labels.size || file.sha256 !== labels.sha256) throw conflict();
  return { sourceJournalId: sourceId, source: authority.source, file };
}
/** At most two verified one-MiB chunks are fetched for a <=128KiB range.
 * This returns copied bytes and rechecks ownership/identity after async work.
 * Per-chunk integrity plus the immutable persisted whole-file proof is not a
 * new independently calculated whole-file digest for this partial range. */
export async function readMappingSourceRange(
  env: AppBindings,
  org: string,
  evidence: MappingSourceFileEvidence,
  start: number,
  end: number,
  options: { signal?: AbortSignal } = {},
): Promise<Uint8Array> {
  active(env, options.signal);
  // Capture all authority/expected identity before the first await.
  const sourceId = evidence.sourceJournalId,
    source = importMappingSource.parse(evidence.source),
    expected = sourceFileReceipt.parse(evidence.file),
    signal = options.signal;
  if (
    expected.state !== "verified" ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    Object.is(start, -0) ||
    Object.is(end, -0) ||
    start < 0 ||
    end < start ||
    end > expected.size ||
    end - start > MAPPING_SOURCE_READ_BYTES
  )
    throw invalid();
  await readOwnedMappingSource(env, org, sourceId, source);
  active(env, signal);
  const file = await ownedFile(env, org, sourceId, expected.id);
  active(env, signal);
  if (JSON.stringify(file) !== JSON.stringify(expected)) throw conflict();
  const result = new Uint8Array(end - start);
  for (let offset = start; offset < end;) {
    const index = Math.floor(offset / ARCHIVE_CHUNK_BYTES),
      bytes = await downloadSourceChunk(
        env,
        org,
        sourceId,
        file.id,
        Math.floor(index / 32),
        index % 32,
      );
    active(env, signal);
    const expectedSize = Math.min(ARCHIVE_CHUNK_BYTES, file.size - index * ARCHIVE_CHUNK_BYTES);
    if (bytes.length !== expectedSize) throw conflict();
    const chunkOffset = offset % ARCHIVE_CHUNK_BYTES,
      length = Math.min(end - offset, bytes.length - chunkOffset);
    if (length <= 0) throw conflict();
    result.set(bytes.subarray(chunkOffset, chunkOffset + length), offset - start);
    offset += length;
  }
  await readOwnedMappingSource(env, org, sourceId, source);
  active(env, signal);
  const final = await ownedFile(env, org, sourceId, file.id);
  active(env, signal);
  if (JSON.stringify(final) !== JSON.stringify(expected)) throw conflict();
  return result;
}
