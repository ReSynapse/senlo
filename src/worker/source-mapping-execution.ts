/** Owned bounded preparation. Private cursors and projection evidence never
 * come from clients; preparation itself cannot publish mail. */
import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { archiveSha256 } from "../core/archive-hash.ts";
import { archivePathKey } from "../core/archive-selection.ts";
import { encodeArchiveMetadata } from "../core/archive-metadata.ts";
import {
  SOURCE_MAPPING_EXECUTION_LIMITS,
  beginSourceMappingExecution,
  decodeSourceMappingExecutionCursor,
  stepSourceMappingExecution as advanceExecution,
  type SourceMappingExecutionInput,
} from "../core/source-mapping-execution.ts";
import {
  sourceMappingExecutionProjection,
  sourceMappingExecutionReceipt,
  type SourceMappingExecutionStepInput,
} from "../core/contracts/source-mapping-execution.ts";
import {
  PROTON_METADATA_STREAM_LIMITS,
  ProtonMetadataStreamError,
} from "../core/proton-metadata-stream.ts";
import { ImportMappingProjectionError } from "../core/import-mapping-projection.ts";
import { createDb } from "./db/client.ts";
import { category } from "./db/schema/index.ts";
import { fileBucket } from "./attachments.ts";
import { workspaceObject } from "./object-encryption.ts";
import { readRetainedSourceItem } from "./mail-source-items.ts";
import { openSourceMappingPublication } from "./source-mapping-publication.ts";
import { createVerifiedImportMappingWinnerPorts } from "./import-mapping-winner-ports.ts";
import {
  readMappingSourceFile,
  readMappingSourceRange,
  type MappingSourceFileEvidence,
} from "./import-mapping-source-proof.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";

const conflict = () =>
  new HTTPException(409, {
    message: "Import preparation changed. Keep this publication and refresh its item receipt.",
  });
const missing = () => new HTTPException(404, { message: "Import preparation not found." });
const unavailable = () =>
  new HTTPException(503, {
    message:
      "Import preparation was not confirmed. Read this same publication item before explicitly retrying.",
  });
const invalid = () =>
  new HTTPException(422, {
    message: "This source item is not ready for mapped publication.",
  });

type ExecutionRow = {
  id: string;
  organization_id: string;
  publication_id: string;
  source_item_id: string;
  source_item_sha256: string;
  revision: number;
  state: "preparing" | "prepared";
  cursor: ArrayBuffer | number[];
  projection: ArrayBuffer | number[] | null;
  projection_sha256: string | null;
  created_at: string;
};
function bytes(value: ArrayBuffer | number[] | Uint8Array) {
  return value instanceof Uint8Array
    ? Uint8Array.from(value)
    : value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : Uint8Array.from(value);
}
function blob(value: Uint8Array) {
  return Uint8Array.from(value).buffer;
}
function equal(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}
async function ownedExecution(env: AppBindings, org: string, pubId: string, itemId: string) {
  const row = await env.DB.prepare(`SELECT * FROM source_mapping_execution
    WHERE organization_id=? AND publication_id=? AND source_item_id=? LIMIT 1`)
    .bind(org, pubId, itemId)
    .first<ExecutionRow>();
  assertLiveService(env);
  return row;
}
async function context(
  env: AppBindings,
  org: string,
  pubId: string,
  itemId: string,
  current = false,
) {
  assertLiveService(env);
  const publication = await openSourceMappingPublication(env, org, pubId, { current }),
    retained = await readRetainedSourceItem(env, org, publication.binding.sourceJournalId, itemId),
    { item, record } = retained;
  if (
    record.issue ||
    !record.mime?.size ||
    !record.normalized?.size ||
    !record.receivedAt ||
    record.filename.length > 1000
  )
    throw invalid();
  if (
    retained.job.root !== publication.source.job.root ||
    retained.job.mailboxId !== publication.job.mailboxId
  )
    throw conflict();
  let metadata: MappingSourceFileEvidence | null = null;
  if (record.metadata) {
    if (!item.metadataFileId) throw conflict();
    metadata = await readMappingSourceFile(
      env,
      org,
      publication.binding.sourceJournalId,
      publication.source.source,
      item.metadataFileId,
    );
    if (
      metadata.file.path !== record.metadata.path ||
      metadata.file.size !== record.metadata.size ||
      metadata.file.sha256 !== record.metadata.sha256
    )
      throw conflict();
  } else if (item.metadataFileId !== null) throw conflict();
  if (publication.source.root.source === "proton" && (!metadata || !publication.source.root.labels))
    throw conflict();
  if (
    (publication.source.root.source === "proton" && record.labelsIncomplete) ||
    (publication.source.root.source !== "proton" && record.metadata !== null)
  )
    throw invalid();
  assertLiveService(env);
  return { publication, retained, metadata, org };
}
type Context = Awaited<ReturnType<typeof context>>;
function input(ctx: Context, executionId: string): SourceMappingExecutionInput {
  return {
    binding: {
      ...ctx.publication.binding,
      organizationId: ctx.org,
      executionId,
      sourceItemId: ctx.retained.item.id,
      sourceItemSha256: ctx.retained.item.sha256,
      kind: ctx.publication.source.root.source,
      labelsSha256: ctx.publication.source.root.labels?.sha256 ?? null,
      metadata: ctx.metadata
        ? {
            id: ctx.metadata.file.id,
            size: ctx.metadata.file.size,
            sha256: ctx.metadata.file.sha256,
          }
        : null,
    },
    record: ctx.retained.record,
  };
}
/** Captured raw bindings are repeated inside every adoption, after all R2 and
 * indexed-winner awaits. Historical reads deliberately do not use this guard. */
function guard(ctx: Context) {
  const {
    publication: {
      job: j,
      binding: b,
      source: { job: s },
      verification: { review: r },
    },
    retained: { item: i },
    metadata,
  } = ctx;
  // D1 limits expression depth to 100. Balance the complete conjunction rather
  // than letting SQLite build a left-deep chain from all independent proofs.
  function conjunction(parts: string[]): string {
    if (parts.length === 1) return parts[0]!;
    const middle = Math.floor(parts.length / 2);
    return `(${conjunction(parts.slice(0, middle))} AND ${conjunction(parts.slice(middle))})`;
  }
  return {
    sql: `SELECT 1 FROM mail_import_job j
      JOIN mail_source_job s ON s.id=j.source_journal_id AND s.organization_id=j.organization_id
      JOIN mailbox m ON m.id=s.mailbox_id AND m.organization_id=s.organization_id
      JOIN import_mapping_review r ON r.id=j.mapping_review_id AND r.organization_id=j.organization_id AND r.source_journal_id=s.id
      JOIN mail_source_item i ON i.id=? AND i.organization_id=s.organization_id AND i.job_id=s.id
      WHERE ${conjunction([
        "j.id=?",
        "j.organization_id=?",
        "j.mailbox_id=?",
        "j.source_journal_id=?",
        "j.metadata=?",
        "j.source=?",
        "j.expected_count=?",
        "j.state='active'",
        "j.mapping_review_id=?",
        "j.mapping_root_sha256=?",
        "j.mapping_index_revision=?",
        "j.predecessor_publication_id IS ?",
        "s.publication_head_id=j.id",
        "s.mailbox_id=j.mailbox_id",
        "s.root=?",
        "s.state='source_verified'",
        "s.items_state='verified'",
        "s.verified_files=?",
        "s.verified_bytes=?",
        "s.inventory_hash=?",
        "s.verified_items=?",
        "s.ready_items=?",
        "s.rejected_items=?",
        "s.items_hash IS ?",
        "r.root_sha256=?",
        "r.root=?",
        "r.state='declared'",
        "r.revision=?",
        "r.verification_state='verified'",
        "r.verification_revision=?",
        "r.verification_cursor=?",
        "i.state='verified'",
        "i.sha256=?",
        "i.ordinal=?",
        "i.source_key=?",
        "i.size=?",
        "i.chunks=?",
        "i.received_mask=?",
        "i.preview IS ?",
        "i.source_file_id IS ?",
        "i.metadata_file_id IS ?",
        ...(metadata
          ? [
              "EXISTS(SELECT 1 FROM mail_source_file f WHERE f.id=i.metadata_file_id AND f.organization_id=s.organization_id AND f.job_id=s.id AND f.state='verified' AND f.path=? AND f.path_key=? AND f.size=? AND f.sha256=? AND f.chunks=? AND f.verified_chunks=? AND f.last_modified=?)",
            ]
          : []),
      ])}`,
    args: [
      i.id,
      j.id,
      ctx.org,
      j.mailboxId,
      b.sourceJournalId,
      j.metadata,
      j.source,
      j.expectedCount,
      b.mappingReviewId,
      b.mappingRootSha256,
      b.verifiedIndexRevision,
      b.predecessorPublicationId,
      s.root,
      s.verifiedFiles,
      s.verifiedBytes,
      s.inventoryHash,
      s.verifiedItems,
      s.readyItems,
      s.rejectedItems,
      s.itemsHash,
      r.rootSha256,
      blob(r.root),
      r.revision,
      r.verificationRevision,
      blob(r.verificationCursor!),
      i.sha256,
      i.ordinal,
      i.sourceKey,
      i.size,
      i.chunks,
      i.receivedMask,
      i.preview,
      i.sourceFileId,
      i.metadataFileId,
      ...(metadata
        ? [
            JSON.stringify(metadata.file.path),
            archivePathKey(metadata.file.path),
            metadata.file.size,
            metadata.file.sha256,
            metadata.file.chunks,
            metadata.file.verifiedChunks,
            metadata.file.lastModified,
          ]
        : []),
    ],
  };
}
function validateRow(ctx: Context, row: ExecutionRow) {
  if (
    row.organization_id !== ctx.org ||
    row.publication_id !== ctx.publication.job.id ||
    row.source_item_id !== ctx.retained.item.id ||
    row.source_item_sha256 !== ctx.retained.item.sha256 ||
    !Number.isSafeInteger(row.revision) ||
    row.revision < 0 ||
    !["preparing", "prepared"].includes(row.state)
  )
    throw conflict();
  const captured = input(ctx, row.id),
    cursor = bytes(row.cursor),
    decoded = decodeSourceMappingExecutionCursor(cursor, captured);
  if (
    (row.state === "prepared") !== (decoded.phase === "done") ||
    (row.state === "prepared" && row.revision === 0) ||
    (row.revision === 0 && !equal(cursor, beginSourceMappingExecution(captured)))
  )
    throw conflict();
  let projection = null;
  if (row.state === "prepared") {
    if (!row.projection || !row.projection_sha256 || !decoded.projection) throw conflict();
    projection = sourceMappingExecutionProjection.parse(decoded.projection);
    const expected = encodeArchiveMetadata(projection, SOURCE_MAPPING_EXECUTION_LIMITS.cursorBytes);
    if (
      !equal(expected, bytes(row.projection)) ||
      archiveSha256(expected) !== row.projection_sha256
    )
      throw conflict();
  } else if (row.projection !== null || row.projection_sha256 !== null) throw conflict();
  return { input: captured, cursor, decoded, projection };
}
function validated(ctx: Context, row: ExecutionRow) {
  try {
    return validateRow(ctx, row);
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw conflict();
  }
}
function receipt(ctx: Context, row: ExecutionRow) {
  const { decoded, projection } = validated(ctx, row);
  return sourceMappingExecutionReceipt.parse({
    id: row.id,
    publicationId: row.publication_id,
    sourceItemId: row.source_item_id,
    sourceItemSha256: row.source_item_sha256,
    revision: row.revision,
    state: row.state,
    phase: decoded.phase,
    projection: projection
      ? {
          state: projection.state,
          category: projection.category,
          winningOrdinals: projection.winningOrdinals,
        }
      : null,
    projectionSha256: row.projection_sha256,
  });
}

export async function readSourceMappingExecution(
  env: AppBindings,
  org: string,
  pubId: string,
  itemId: string,
) {
  const ctx = await context(env, org, pubId, itemId),
    row = await ownedExecution(env, org, pubId, itemId);
  if (!row) throw missing();
  return receipt(ctx, row);
}
export async function openPreparedSourceMappingExecution(
  env: AppBindings,
  org: string,
  pubId: string,
  itemId: string,
) {
  const ctx = await context(env, org, pubId, itemId),
    row = await ownedExecution(env, org, pubId, itemId);
  if (!row) throw missing();
  const value = validated(ctx, row);
  if (!value.projection || row.state !== "prepared") throw conflict();
  const base = guard(ctx),
    proof = validated(ctx, row);
  const writeGuard = compactGuard({
    sql: `${base.sql} AND EXISTS(SELECT 1 FROM source_mapping_execution execution
      WHERE (execution.id,execution.organization_id,execution.publication_id,execution.source_item_id,execution.source_item_sha256,execution.revision,execution.state,execution.cursor,execution.projection,execution.projection_sha256)
        IS (?,?,?,?,?,?,'prepared',?,?,?))`,
    args: [
      ...base.args,
      row.id,
      org,
      pubId,
      itemId,
      row.source_item_sha256,
      row.revision,
      blob(proof.cursor),
      blob(bytes(row.projection!)),
      row.projection_sha256!,
    ],
  });
  return {
    writeGuard,
    execution: row,
    projection: value.projection,
    projectionSha256: row.projection_sha256!,
    binding: ctx.publication.binding,
    record: ctx.retained.record,
    source: ctx.publication.source,
    verification: ctx.publication.verification,
  };
}
function scratchKey(executionId: string, key: string) {
  if (!/^proton-metadata-stack\/[a-f0-9]{64}$/.test(key)) throw conflict();
  return `source-mapping-execution/${executionId}/${key}`;
}
function scratchPorts(env: AppBindings, org: string, executionId: string) {
  const bucket = fileBucket(env);
  async function get(key: string) {
    const object = await bucket.get(scratchKey(executionId, key));
    assertLiveService(env);
    if (!object) return null;
    if (object.size > PROTON_METADATA_STREAM_LIMITS.stackPageBytes) throw conflict();
    const value = new Uint8Array(await object.arrayBuffer());
    assertLiveService(env);
    if (
      value.length !== object.size ||
      archiveSha256(value) !== key.slice("proton-metadata-stack/".length)
    )
      throw conflict();
    return value;
  }
  return {
    get,
    async insert(key: string, value: Uint8Array) {
      const objectKey = scratchKey(executionId, key);
      if (
        !(value instanceof Uint8Array) ||
        value.length > PROTON_METADATA_STREAM_LIMITS.stackPageBytes ||
        archiveSha256(value) !== key.slice("proton-metadata-stack/".length)
      )
        throw conflict();
      assertLiveService(env);
      const result = await bucket.put(objectKey, blob(value), {
        onlyIf: { etagDoesNotMatch: "*" },
        customMetadata: workspaceObject(org),
      });
      assertLiveService(env);
      const stored = await get(key);
      if (!stored || !equal(stored, value)) throw unavailable();
      return result !== null;
    },
  };
}
export async function stepSourceMappingExecution(
  env: AppBindings,
  org: string,
  pubId: string,
  itemId: string,
  request: SourceMappingExecutionStepInput,
) {
  const expected = {
      sourceItemSha256: request.sourceItemSha256,
      expectedRevision: request.expectedRevision,
    },
    ctx = await context(env, org, pubId, itemId, true);
  if (
    ctx.publication.job.state !== "active" ||
    expected.sourceItemSha256 !== ctx.retained.item.sha256 ||
    !Number.isSafeInteger(expected.expectedRevision) ||
    expected.expectedRevision < 0
  )
    throw conflict();
  let row = await ownedExecution(env, org, pubId, itemId);
  if (!row) {
    if (expected.expectedRevision !== 0) throw conflict();
    const id = crypto.randomUUID(),
      start = beginSourceMappingExecution(input(ctx, id)),
      g = guard(ctx);
    let failed = false;
    try {
      assertLiveService(env);
      await env.DB.prepare(`INSERT INTO source_mapping_execution(id,organization_id,publication_id,source_item_id,source_item_sha256,revision,state,cursor,created_at)
        SELECT ?,?,?,?,?,0,'preparing',?,? WHERE EXISTS(${g.sql}) ON CONFLICT DO NOTHING`)
        .bind(
          id,
          org,
          pubId,
          itemId,
          expected.sourceItemSha256,
          blob(start),
          new Date().toISOString(),
          ...g.args,
        )
        .run();
    } catch {
      failed = true;
    }
    row = await ownedExecution(env, org, pubId, itemId);
    if (!row) throw failed ? unavailable() : conflict();
  }
  const initial = validated(ctx, row);
  if (row.revision !== expected.expectedRevision) throw conflict();
  if (row.state === "prepared") return receipt(ctx, row);
  if (row.revision === Number.MAX_SAFE_INTEGER) throw conflict();
  const winner = await createVerifiedImportMappingWinnerPorts(
    env,
    org,
    ctx.publication.binding.mappingReviewId,
    itemId,
    expected.sourceItemSha256,
  );
  if (
    winner.binding.mappingId !== ctx.publication.binding.mappingReviewId ||
    winner.binding.mappingRootSha256 !== ctx.publication.binding.mappingRootSha256 ||
    winner.binding.indexRevision !== ctx.publication.binding.verifiedIndexRevision
  )
    throw conflict();
  const result = await advanceExecution(initial.input, initial.cursor, {
    earliest: winner.ports.earliest,
    readMetadataRange(start, end) {
      if (!ctx.metadata) throw conflict();
      return readMappingSourceRange(env, org, ctx.metadata, start, end);
    },
    spool: scratchPorts(env, org, row.id),
    async readCategory(id) {
      const [current] = await createDb(env.DB)
        .select()
        .from(category)
        .where(and(eq(category.id, id), eq(category.organizationId, org)))
        .limit(1);
      assertLiveService(env);
      return current ?? null;
    },
  }).catch((error: unknown) => {
    if (error instanceof HTTPException) throw error;
    if (error instanceof ImportMappingProjectionError)
      throw error.code === "category_unavailable" ? unavailable() : conflict();
    if (error instanceof ProtonMetadataStreamError)
      throw error.code === "invalid" ? invalid() : unavailable();
    if (
      error instanceof Error &&
      error.message === "Original source mapping execution proof is inconsistent."
    )
      throw invalid();
    throw unavailable();
  });
  const g = guard(ctx),
    projection = result.projection
      ? encodeArchiveMetadata(result.projection, SOURCE_MAPPING_EXECUTION_LIMITS.cursorBytes)
      : null;
  if (
    result.done !== (projection !== null) ||
    (projection && archiveSha256(projection) !== result.projectionSha256)
  )
    throw conflict();
  let failed = false;
  try {
    assertLiveService(env);
    await env.DB.prepare(`UPDATE source_mapping_execution SET revision=revision+1,state=?,cursor=?,projection=?,projection_sha256=?
      WHERE id=? AND organization_id=? AND publication_id=? AND source_item_id=? AND source_item_sha256=?
      AND state='preparing' AND revision=? AND cursor=? AND projection IS NULL AND projection_sha256 IS NULL AND EXISTS(${g.sql})`)
      .bind(
        result.done ? "prepared" : "preparing",
        blob(result.cursor),
        projection ? blob(projection) : null,
        result.projectionSha256,
        row.id,
        org,
        pubId,
        itemId,
        expected.sourceItemSha256,
        row.revision,
        blob(initial.cursor),
        ...g.args,
      )
      .run();
  } catch {
    failed = true;
  }
  const current = await ownedExecution(env, org, pubId, itemId);
  if (!current) throw failed ? unavailable() : conflict();
  validated(ctx, current);
  if (current.revision !== row.revision + 1 || !equal(bytes(current.cursor), result.cursor))
    throw failed ? unavailable() : conflict();
  return receipt(ctx, current);
}

/** A bound scalar capture avoids exhausting D1's bind count in the complete
 * mail INSERT. Binary proofs remain separate BLOB parameters: hex encoding
 * could double a valid large cursor beyond the database value bound. */
function compactGuard(guard: { sql: string; args: unknown[] }): { sql: string; args: unknown[] } {
  const parts = guard.sql.split("?"),
    values: unknown[] = [],
    blobs: ArrayBuffer[] = [];
  if (parts.length !== guard.args.length + 1) throw conflict();
  let query = "";
  for (let index = 0; index < guard.args.length; index++) {
    const value = guard.args[index];
    query += parts[index]!;
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      const buffer =
        value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      query += `__mapping_capture.blob${blobs.length}`;
      blobs.push(blob(buffer));
      values.push(null);
    } else {
      values.push(value);
      query += `json_extract(__mapping_capture.proof,'$[${index}]')`;
    }
  }
  query += parts.at(-1)!;
  return {
    sql: query.replace(
      "FROM mail_import_job j",
      `FROM (SELECT ? AS proof${blobs.map((_, index) => `,? AS blob${index}`).join("")}) __mapping_capture JOIN mail_import_job j`,
    ),
    args: [JSON.stringify(values), ...blobs],
  };
}
/** Trusted source predicates only. Balanced trees preserve the complete proof
 * below D1's fixed expression-depth bound. */
export function sourceMappingExecutionConjunction(parts: readonly string[]): string {
  if (parts.length === 0) return "1";
  if (parts.length === 1) return parts[0]!;
  const middle = Math.floor(parts.length / 2);
  return `(${sourceMappingExecutionConjunction(parts.slice(0, middle))} AND ${sourceMappingExecutionConjunction(parts.slice(middle))})`;
}
export type PreparedSourceMappingExecution = Awaited<
  ReturnType<typeof openPreparedSourceMappingExecution>
>;
/** Fail-closed marker replaced only by the captured prepared-statement adapter.
 * No request data is interpolated into SQL text. */
export const SOURCE_MAPPING_EXECUTION_SQL = "__senlo_captured_mapping_proof__";
export const SOURCE_MAPPING_EXECUTION_PUBLICATION_SQL = "__senlo_captured_publication_id__";
export const SOURCE_MAPPING_EXECUTION_ORGANIZATION_SQL = "__senlo_captured_organization_id__";
export function sourceMappingExecutionWriteGuard(
  prepared: PreparedSourceMappingExecution,
  state: "active" | "finishing" = "active",
) {
  return {
    sql: prepared.writeGuard.sql.replace(
      "j.state='active'",
      state === "active" ? "j.state='active'" : "j.state='finishing'",
    ),
    args: prepared.writeGuard.args,
  };
}
export function sourceMappingExecutionCondition(
  prepared: PreparedSourceMappingExecution,
  state: "active" | "finishing" = "active",
) {
  const { sql: query, args } = sourceMappingExecutionWriteGuard(prepared, state),
    parts = query.split("?");
  if (parts.length !== args.length + 1)
    throw new Error(
      `Captured source mapping SQL parameter mismatch (${parts.length - 1}/${args.length}).`,
    );
  return sql`EXISTS(${sql.join(
    parts.flatMap((part, index) =>
      index < args.length ? [sql.raw(part), sql`${args[index]}`] : [sql.raw(part)],
    ),
    sql.empty(),
  )})`;
}
/** Counts only real placeholders; quoted SQL text and comments are not binds. */
function parameters(query: string) {
  let count = 0;
  for (let at = 0; at < query.length; at++) {
    const char = query[at]!;
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      const end = char === "[" ? "]" : char;
      while (++at < query.length)
        if (query[at] === end) {
          if (query[at + 1] === end) at++;
          else break;
        }
    } else if (char === "-" && query[at + 1] === "-") {
      while (at < query.length && query[at] !== "\n") at++;
    } else if (char === "/" && query[at + 1] === "*") {
      at += 2;
      while (at < query.length && !(query[at] === "*" && query[at + 1] === "/")) at++;
      at++;
    } else if (char === "?") count++;
  }
  return count;
}
export function sourceMappingExecutionStatement(
  env: AppBindings,
  prepared: PreparedSourceMappingExecution | null,
  query: string,
) {
  if (!prepared || !query.includes(SOURCE_MAPPING_EXECUTION_SQL)) return env.DB.prepare(query);
  const tokens = new RegExp(
      `(${SOURCE_MAPPING_EXECUTION_SQL}|${SOURCE_MAPPING_EXECUTION_PUBLICATION_SQL}|${SOURCE_MAPPING_EXECUTION_ORGANIZATION_SQL})`,
      "g",
    ),
    parts = query.split(tokens),
    expanded = parts
      .map((part) =>
        part === SOURCE_MAPPING_EXECUTION_SQL
          ? `EXISTS(${prepared.writeGuard.sql})`
          : part === SOURCE_MAPPING_EXECUTION_PUBLICATION_SQL ||
              part === SOURCE_MAPPING_EXECUTION_ORGANIZATION_SQL
            ? "?"
            : part,
      )
      .join("");
  if (expanded.includes("__senlo_captured_"))
    throw new Error("Mapped publication SQL token was not expanded.");
  return {
    bind(...values: unknown[]) {
      const bound: unknown[] = [];
      let offset = 0;
      for (const part of parts) {
        if (part === SOURCE_MAPPING_EXECUTION_SQL) bound.push(...prepared.writeGuard.args);
        else if (part === SOURCE_MAPPING_EXECUTION_PUBLICATION_SQL)
          bound.push(prepared.binding.publicationId);
        else if (part === SOURCE_MAPPING_EXECUTION_ORGANIZATION_SQL)
          bound.push(prepared.execution.organization_id);
        else {
          const amount = parameters(part);
          bound.push(...values.slice(offset, offset + amount));
          offset += amount;
        }
      }
      if (offset !== values.length)
        throw new Error(`Mapped publication SQL parameter mismatch (${offset}/${values.length}).`);
      return env.DB.prepare(expanded).bind(...bound);
    },
  };
}
