/** Private verifier storage. Cursors come only from owned server work. The
 * terminal semantic guard marks the index verified; it never authorizes mail
 * publication or grants lasting approval of current category definitions. */
import { Buffer } from "node:buffer";
import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  encodeMappingVerificationIndex,
  decodeMappingVerificationIndex,
  type MappingVerificationBinding,
  type MappingVerificationIndexEntry,
} from "../core/import-mapping-verification-index.ts";
import { IMPORT_MAPPING_LIMITS } from "../core/contracts/import-mapping.ts";
import { decodeImportMappingRoot, hashImportMappingRoot } from "../core/import-mapping-manifest.ts";
import { createDb } from "./db/client.ts";
import { importMappingIndex } from "./db/schema/index.ts";
import { ownedMappingReview } from "./import-mapping-review.ts";
import { readOwnedMappingSource } from "./import-mapping-source-proof.ts";
import type { AppBindings } from "./env.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { decodeImportMappingSemanticsCursor } from "../core/import-mapping-semantics.ts";
import {
  beginImportMappingProvider,
  encodeImportMappingProviderCursor,
} from "../core/import-mapping-provider.ts";

const conflict = () =>
  new HTTPException(409, {
    message: "Mapping verification changed or is incomplete. Refresh this same review.",
  });
const invalid = () =>
  new HTTPException(422, { message: "Mapping verification exceeds its bounded step." });
export async function openMappingVerification(env: AppBindings, org: string, id: string) {
  const review = await ownedMappingReview(env, org, id),
    root = decodeImportMappingRoot(review.root);
  if (review.state !== "declared" || hashImportMappingRoot(root) !== review.rootSha256)
    throw conflict();
  if (
    !Number.isSafeInteger(review.verificationRevision) ||
    review.verificationRevision < 0 ||
    !["pending", "verifying", "verified"].includes(review.verificationState) ||
    (review.verificationState === "pending" &&
      (review.verificationRevision !== 0 || review.verificationCursor !== null)) ||
    (review.verificationState !== "pending" &&
      (review.verificationRevision === 0 || !review.verificationCursor?.length)) ||
    (review.verificationCursor &&
      review.verificationCursor.length > IMPORT_MAPPING_LIMITS.pageBytes)
  )
    throw conflict();
  const source = await readOwnedMappingSource(env, org, review.sourceJournalId, root.source);
  const binding: MappingVerificationBinding = {
    organizationId: org,
    reviewId: id,
    sourceJournalId: review.sourceJournalId,
    sourceRootSha256: root.source.rootSha256,
    mappingRootSha256: review.rootSha256,
  };
  return { review, root, source, binding };
}
export type MappingVerificationContext = Awaited<ReturnType<typeof openMappingVerification>>;
/** Explicit initialization discards unadopted pending frames before any census
 * work. The delete and fresh cursor claim are one transaction under the same
 * original-source/review fence; a peer cannot clear an adopted cursor's facts. */
export async function initializeMappingVerification(
  env: AppBindings,
  context: MappingVerificationContext,
) {
  assertLiveService(env);
  if (
    context.review.verificationState !== "pending" ||
    context.review.verificationRevision !== 0 ||
    context.review.verificationCursor !== null
  )
    throw conflict();
  const cursor = encodeImportMappingProviderCursor(
      beginImportMappingProvider(context.source.root, context.binding),
    ),
    g = mappingVerificationSqlGuard(context),
    b = context.binding;
  const result = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM import_mapping_index WHERE review_id=? AND organization_id=? AND EXISTS(${g.sql})`,
    ).bind(b.reviewId, b.organizationId, ...g.args),
    env.DB.prepare(
      `UPDATE import_mapping_review SET verification_state='verifying',verification_revision=1,verification_cursor=? WHERE id=? AND organization_id=? AND EXISTS(${g.sql})`,
    ).bind(Uint8Array.from(cursor).buffer, b.reviewId, b.organizationId, ...g.args),
  ]);
  if (result[1]?.meta.changes !== 1) throw conflict();
  const current = await openMappingVerification(env, b.organizationId, b.reviewId);
  if (
    current.review.verificationRevision !== 1 ||
    !current.review.verificationCursor?.equals(cursor)
  )
    throw conflict();
  return current;
}
const indexId = (context: MappingVerificationContext, kind: string, key: string) =>
  `${context.review.id}:${kind}:${key}`;
/** The same source root, original complete counters, mailbox ownership and both
 * journal revisions are checked inside every SQL mutation, after all awaits. */
export function mappingVerificationSqlGuard(context: MappingVerificationContext) {
  const {
    review: r,
    source: { job: s },
    binding: b,
  } = context;
  return {
    sql: `SELECT 1 FROM import_mapping_review r
      JOIN mail_source_job s ON s.id=r.source_journal_id AND s.organization_id=r.organization_id
      JOIN mailbox m ON m.id=s.mailbox_id AND m.organization_id=s.organization_id
      WHERE r.id=? AND r.organization_id=? AND r.source_journal_id=? AND r.root_sha256=?
      AND r.root=? AND r.state='declared' AND r.revision=? AND r.verification_revision=? AND r.verification_cursor IS ? AND r.verification_state IN ('pending','verifying')
      AND s.root=? AND s.state='source_verified' AND s.items_state='verified'
      AND s.verified_files=? AND s.verified_bytes=? AND s.inventory_hash=? AND s.verified_items=? AND s.ready_items=? AND s.rejected_items=? AND s.items_hash=?`,
    args: [
      b.reviewId,
      b.organizationId,
      b.sourceJournalId,
      b.mappingRootSha256,
      Uint8Array.from(r.root).buffer,
      r.revision,
      r.verificationRevision,
      r.verificationCursor ? Uint8Array.from(r.verificationCursor).buffer : null,
      s.root,
      s.verifiedFiles,
      s.verifiedBytes,
      s.inventoryHash,
      s.verifiedItems,
      s.readyItems,
      s.rejectedItems,
      s.itemsHash,
    ],
  };
}
const guard = mappingVerificationSqlGuard;
export function validateMappingVerificationRow(
  context: MappingVerificationContext,
  row: typeof importMappingIndex.$inferSelect,
) {
  let decoded: ReturnType<typeof decodeMappingVerificationIndex>;
  try {
    decoded = decodeMappingVerificationIndex(row.bytes, context.binding);
  } catch {
    throw conflict();
  }
  if (
    row.id !== indexId(context, decoded.entry.kind, decoded.key) ||
    row.organizationId !== context.binding.organizationId ||
    row.reviewId !== context.binding.reviewId ||
    row.kind !== decoded.entry.kind ||
    row.key !== decoded.key ||
    row.sha256 !== decoded.sha256 ||
    row.ordinal !== decoded.ordinal ||
    row.selectorSha256 !== decoded.selectorSha256 ||
    row.field !== decoded.field ||
    row.whenOrigin !== decoded.whenOrigin ||
    row.whenFolder !== decoded.whenFolder ||
    row.categoryId !== decoded.categoryId ||
    row.categoryName !== decoded.categoryName ||
    row.categoryDescription !== decoded.categoryDescription ||
    row.categoryColor !== decoded.categoryColor ||
    !Number.isSafeInteger(row.insertedRevision) ||
    row.insertedRevision < 1 ||
    row.insertedRevision >
      context.review.verificationRevision +
        (context.review.verificationState === "verified" ? 0 : 1)
  )
    throw conflict();
  return decoded;
}
export async function readMappingVerificationEntry(
  env: AppBindings,
  context: MappingVerificationContext,
  kind: MappingVerificationIndexEntry["kind"],
  key: string,
) {
  // Context is private server state, nevertheless recheck current ownership and
  // source before reading a fact that could influence the next derived step.
  const current = await openMappingVerification(
    env,
    context.binding.organizationId,
    context.binding.reviewId,
  );
  if (
    current.review.verificationRevision !== context.review.verificationRevision ||
    current.review.rootSha256 !== context.review.rootSha256 ||
    current.review.revision !== context.review.revision
  )
    throw conflict();
  const [row] = await createDb(env.DB)
    .select()
    .from(importMappingIndex)
    .where(
      and(
        eq(importMappingIndex.organizationId, context.binding.organizationId),
        eq(importMappingIndex.reviewId, context.binding.reviewId),
        eq(importMappingIndex.kind, kind),
        eq(importMappingIndex.key, key),
      ),
    )
    .limit(1);
  return row ? validateMappingVerificationRow(context, row) : null;
}
function insertion(
  env: AppBindings,
  context: MappingVerificationContext,
  input: MappingVerificationIndexEntry,
) {
  const encoded = encodeMappingVerificationIndex(context.binding, input),
    g = guard(context),
    revision = context.review.verificationRevision + 1;
  if (!Number.isSafeInteger(revision)) throw conflict();
  return {
    encoded,
    statement: env.DB.prepare(`INSERT INTO import_mapping_index
    (id,organization_id,review_id,kind,data_key,ordinal,selector_sha256,field,when_origin,when_folder,category_id,category_name,category_description,category_color,bytes,sha256,inserted_revision)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(${g.sql}) ON CONFLICT DO NOTHING`).bind(
      indexId(context, input.kind, encoded.key),
      context.binding.organizationId,
      context.binding.reviewId,
      input.kind,
      encoded.key,
      encoded.ordinal,
      encoded.selectorSha256,
      encoded.field,
      encoded.whenOrigin,
      encoded.whenFolder,
      encoded.categoryId,
      encoded.categoryName,
      encoded.categoryDescription,
      encoded.categoryColor,
      Uint8Array.from(encoded.bytes).buffer,
      encoded.sha256,
      revision,
      ...g.args,
    ),
  };
}
/** Content-addressed JSON stack frames may be staged before the cursor CAS.
 * A lost reply permits exact replay, never a replacement body or cursor advance. */
export async function stageMappingVerificationSpool(
  env: AppBindings,
  context: MappingVerificationContext,
  input: Extract<MappingVerificationIndexEntry, { kind: "parser-spool" }>,
) {
  assertLiveService(env);
  const { encoded, statement } = insertion(env, context, input);
  await statement.run();
  const saved = await readMappingVerificationEntry(env, context, input.kind, encoded.key);
  if (!saved || saved.sha256 !== encoded.sha256 || !Buffer.from(saved.bytes).equals(encoded.bytes))
    throw conflict();
}
/** Bounded atomic cursor/fact advance. The terminal semantic verifier will own
 * its separate final proof; this storage primitive deliberately cannot set verified. */
export async function commitMappingVerificationStep(
  env: AppBindings,
  context: MappingVerificationContext,
  value: {
    cursor: Uint8Array;
    entries: readonly MappingVerificationIndexEntry[];
    discardMetadataItemId?: string;
  },
) {
  assertLiveService(env);
  const discard = value.discardMetadataItemId;
  if (
    !(value.cursor instanceof Uint8Array) ||
    !value.cursor.length ||
    value.cursor.length > IMPORT_MAPPING_LIMITS.pageBytes ||
    !Array.isArray(value.entries) ||
    value.entries.length > 16 ||
    (discard !== undefined &&
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(discard))
  )
    throw invalid();
  // Validate the outer bounds before copying; insertion captures each strict
  // schema and canonical frame synchronously before the first asynchronous write.
  const cursor = Uint8Array.from(value.cursor),
    prepared: ReturnType<typeof insertion>[] = [],
    g = guard(context),
    revision = context.review.verificationRevision + 1;
  if (!Number.isSafeInteger(revision)) throw conflict();
  let bytes = 0;
  for (const entry of value.entries) {
    const next = insertion(env, context, entry);
    // Cleanup must not erase one of the exact facts required by the same
    // cursor update, or the delete could succeed while its update fails.
    if (
      discard &&
      next.encoded.entry.kind === "metadata-id-page" &&
      next.encoded.entry.value.sourceItemId === discard
    )
      throw invalid();
    bytes += next.encoded.bytes.length;
    if (bytes > IMPORT_MAPPING_LIMITS.pageBytes) throw invalid();
    prepared.push(next);
  }
  const unique = new Map<string, string>();
  for (const p of prepared) {
    const key = p.encoded.entry.kind + ":" + p.encoded.key,
      old = unique.get(key);
    if (old && old !== p.encoded.sha256) throw conflict();
    unique.set(key, p.encoded.sha256);
  }
  // An immutable conflict makes the final update false; none of the staged
  // facts can become authority until a complete semantic verifier adopts them.
  const checks = prepared
    .map(() => `EXISTS(SELECT 1 FROM import_mapping_index i WHERE i.id=? AND i.bytes=?)`)
    .join(" AND ");
  const proofArgs = prepared.flatMap((p) => [
    indexId(context, p.encoded.entry.kind, p.encoded.key),
    Uint8Array.from(p.encoded.bytes).buffer,
  ]);
  const statements = prepared.map((p) => p.statement);
  if (discard)
    statements.push(
      env.DB.prepare(`DELETE FROM import_mapping_index WHERE organization_id=? AND review_id=? AND kind='metadata-id-page'
    AND data_key>=? AND data_key<? AND EXISTS(${g.sql})${checks ? " AND " + checks : ""}`).bind(
        context.binding.organizationId,
        context.binding.reviewId,
        discard + "/",
        discard + "0",
        ...g.args,
        ...proofArgs,
      ),
    );
  statements.push(
    env.DB.prepare(`UPDATE import_mapping_review SET verification_state='verifying',verification_revision=?,verification_cursor=?
    WHERE id=? AND organization_id=? AND EXISTS(${g.sql})${checks ? " AND " + checks : ""}`).bind(
      revision,
      cursor.buffer,
      context.binding.reviewId,
      context.binding.organizationId,
      ...g.args,
      ...proofArgs,
    ),
  );
  const result = await env.DB.batch(statements);
  if (result.at(-1)?.meta.changes !== 1) throw conflict();
  const current = await openMappingVerification(
    env,
    context.binding.organizationId,
    context.binding.reviewId,
  );
  if (
    current.review.verificationRevision !== revision ||
    !current.review.verificationCursor ||
    !current.review.verificationCursor.equals(cursor)
  )
    throw conflict();
  return current;
}

/** Terminal semantic proof, not publication approval. All frozen category
 * definitions are checked together inside the same revision-fenced SQL write. */
export async function finishMappingVerification(
  env: AppBindings,
  context: MappingVerificationContext,
) {
  assertLiveService(env);
  if (context.review.verificationState !== "verifying" || !context.review.verificationCursor)
    throw conflict();
  const cursor = decodeImportMappingSemanticsCursor(
    context.review.verificationCursor,
    context.root,
    context.binding,
  );
  if (cursor.phase !== "done") throw conflict();
  const revision = context.review.verificationRevision + 1,
    g = guard(context),
    b = context.binding;
  if (!Number.isSafeInteger(revision)) throw conflict();
  const result =
    await env.DB.prepare(`UPDATE import_mapping_review SET verification_state='verified',verification_revision=?
    WHERE id=? AND organization_id=? AND EXISTS(${g.sql})
    AND (SELECT COUNT(*) FROM import_mapping_index WHERE review_id=? AND organization_id=? AND kind='catalog')=?
    AND (SELECT COUNT(*) FROM import_mapping_index WHERE review_id=? AND organization_id=? AND kind='rule-field')=?
    AND NOT EXISTS(SELECT 1 FROM import_mapping_index WHERE review_id=? AND organization_id=? AND (kind='metadata-id-page' OR inserted_revision>?))
    AND NOT EXISTS(SELECT 1 FROM import_mapping_index i LEFT JOIN mail_category c ON c.id=i.category_id AND c.organization_id=i.organization_id
      WHERE i.review_id=? AND i.organization_id=? AND i.category_id IS NOT NULL AND
      (c.id IS NULL OR c.name IS NOT i.category_name OR c.description IS NOT i.category_description OR c.color IS NOT i.category_color))`)
      .bind(
        revision,
        b.reviewId,
        b.organizationId,
        ...g.args,
        b.reviewId,
        b.organizationId,
        context.root.catalog.records,
        b.reviewId,
        b.organizationId,
        cursor.ruleFieldCount,
        b.reviewId,
        b.organizationId,
        context.review.verificationRevision,
        b.reviewId,
        b.organizationId,
      )
      .run();
  if (result.meta.changes !== 1) throw conflict();
  const current = await openMappingVerification(env, b.organizationId, b.reviewId);
  if (
    current.review.verificationState !== "verified" ||
    current.review.verificationRevision !== revision ||
    !current.review.verificationCursor?.equals(context.review.verificationCursor)
  )
    throw conflict();
  return current;
}
