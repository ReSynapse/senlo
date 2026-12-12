/** Immutable mapped-source admission only. This service cannot prepare entries,
 * publish mail or dispatch integrations. Every admitted review is pinned. */
import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import * as c from "../core/contracts/source-mapping-publication.ts";
import { sourcePublicationJobMetadata } from "../core/contracts/mail-source-publication.ts";
import { sourceImportRoot } from "../core/contracts/mail-source-import.ts";
import { encodeArchiveMetadata } from "../core/archive-metadata.ts";
import { archiveSha256 } from "../core/archive-hash.ts";
import { decodeImportMappingSemanticsCursor } from "../core/import-mapping-semantics.ts";
import { sourceFolderMappingHash } from "../core/source-folder-mapping.ts";
import { createDb } from "./db/client.ts";
import { mailImportJob, mailbox } from "./db/schema/index.ts";
import { ownedSourceJob, sourceJobFolderMapping } from "./mail-source-import.ts";
import { openMappingVerification } from "./import-mapping-verification-store.ts";
import { readOwnedMappingSource } from "./import-mapping-source-proof.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";
const conflict = () =>
    new HTTPException(409, {
      message:
        "Publication or selected review changed. Keep this publication ID and refresh its owned history.",
    }),
  missing = () => new HTTPException(404, { message: "Source publication not found." });
const FORMAT = "senlo-source-publication-v3";
type Job = typeof mailImportJob.$inferSelect;
function metadata(binding: c.SourceMappingPublicationBinding) {
  return JSON.stringify({ format: FORMAT, ...binding });
}
function decode(job: Job) {
  try {
    const value = JSON.parse(job.metadata);
    if (!value || typeof value !== "object" || Array.isArray(value) || value.format !== FORMAT)
      throw conflict();
    const { format: _, ...fields } = value,
      binding = c.sourceMappingPublicationBinding.parse(fields);
    if (
      job.metadata !== metadata(binding) ||
      job.id !== binding.publicationId ||
      job.sourceJournalId !== binding.sourceJournalId ||
      job.mailboxId !== binding.mailboxId ||
      job.mappingReviewId !== binding.mappingReviewId ||
      job.mappingRootSha256 !== binding.mappingRootSha256 ||
      job.mappingIndexRevision !== binding.verifiedIndexRevision ||
      job.predecessorPublicationId !== binding.predecessorPublicationId ||
      !["active", "finishing", "complete"].includes(job.state) ||
      !Number.isSafeInteger(job.finishOrdinal) ||
      job.finishOrdinal < 0 ||
      !Number.isSafeInteger(job.finishBytes) ||
      job.finishBytes < 0 ||
      (job.state === "active" &&
        (job.finishOrdinal !== 0 || job.finishHash !== null || job.finishBytes !== 0)) ||
      (job.state === "finishing" && job.finishHash === null) ||
      (job.finishHash !== null && !/^[a-f0-9]{64}$/.test(job.finishHash))
    )
      throw conflict();
    return binding;
  } catch {
    throw conflict();
  }
}
async function ownedJob(env: AppBindings, org: string, id: string) {
  assertLiveService(env);
  const [row] = await createDb(env.DB)
    .select()
    .from(mailImportJob)
    .where(and(eq(mailImportJob.id, id), eq(mailImportJob.organizationId, org)))
    .limit(1);
  assertLiveService(env);
  return row ?? null;
}
function matches(job: Job, binding: c.SourceMappingPublicationBinding) {
  return job.metadata === metadata(binding) && decode(job).publicationId === binding.publicationId;
}
async function source(env: AppBindings, org: string, id: string, rootSha256?: string) {
  const row = await ownedSourceJob(env, org, id),
    root = sourceImportRoot.parse(JSON.parse(row.root)),
    sha = archiveSha256(encodeArchiveMetadata(root, 16384));
  if (rootSha256 !== undefined && sha !== rootSha256) throw conflict();
  return readOwnedMappingSource(env, org, id, { kind: "source-v2", rootSha256: sha });
}
function legacy(job: Job, ctx: Awaited<ReturnType<typeof source>>) {
  try {
    const meta = sourcePublicationJobMetadata.parse(JSON.parse(job.metadata));
    return (
      job.id === ctx.job.id &&
      job.sourceJournalId === ctx.job.id &&
      job.mappingReviewId === null &&
      job.mappingRootSha256 === null &&
      job.mappingIndexRevision === null &&
      job.predecessorPublicationId === null &&
      meta.sourceJournalId === ctx.job.id &&
      meta.rootSha256 === ctx.source.rootSha256 &&
      (meta.folderMappingSha256 ?? null) ===
        sourceFolderMappingHash(sourceJobFolderMapping(ctx.job))
    );
  } catch {
    return false;
  }
}
async function head(env: AppBindings, org: string, ctx: Awaited<ReturnType<typeof source>>) {
  const row =
    await env.DB.prepare(`SELECT s.publication_head_id id,j.id matched,j.source_journal_id source_id,j.mailbox_id box FROM mail_source_job s
  JOIN mailbox b ON b.id=s.mailbox_id AND b.organization_id=s.organization_id
  LEFT JOIN mail_import_job j ON j.id=s.publication_head_id AND j.organization_id=s.organization_id
  WHERE s.id=? AND s.organization_id=? AND s.root=? AND s.state='source_verified' AND s.items_state='verified'`)
      .bind(ctx.job.id, org, ctx.job.root)
      .first<{
        id: string | null;
        matched: string | null;
        source_id: string | null;
        box: string | null;
      }>();
  assertLiveService(env);
  if (
    !row ||
    (row.id !== null &&
      (row.matched !== row.id || row.source_id !== ctx.job.id || row.box !== ctx.job.mailboxId))
  )
    throw conflict();
  if (row.id === null) {
    if (
      await env.DB.prepare(
        "SELECT 1 FROM mail_import_job WHERE organization_id=? AND source_journal_id=? LIMIT 1",
      )
        .bind(org, ctx.job.id)
        .first()
    )
      throw conflict();
  }
  return row.id;
}
export async function readSourceMappingPublicationHead(
  env: AppBindings,
  org: string,
  sourceId: string,
) {
  const ctx = await source(env, org, sourceId),
    currentPublicationId = await head(env, org, ctx);
  return c.sourceMappingPublicationHead.parse({
    sourceJournalId: sourceId,
    sourceRootSha256: ctx.source.rootSha256,
    mailboxId: ctx.job.mailboxId,
    currentPublicationId,
  });
}
export async function openSourceMappingPublication(
  env: AppBindings,
  org: string,
  id: string,
  options: { current?: boolean } = {},
) {
  const job = await ownedJob(env, org, id);
  if (!job) throw missing();
  // Legacy/portable history is served by its existing protocol, never reinterpreted.
  if (job.mappingReviewId === null) throw missing();
  const binding = decode(job),
    ctx = await source(env, org, binding.sourceJournalId, binding.sourceRootSha256),
    verified = await openMappingVerification(env, org, binding.mappingReviewId);
  if (
    job.mailboxId !== ctx.job.mailboxId ||
    job.source !== ctx.root.source ||
    job.expectedCount !== ctx.root.readyCount ||
    verified.review.sourceJournalId !== binding.sourceJournalId ||
    verified.review.rootSha256 !== binding.mappingRootSha256 ||
    verified.review.verificationState !== "verified" ||
    verified.review.verificationRevision !== binding.verifiedIndexRevision ||
    !verified.review.verificationCursor ||
    decodeImportMappingSemanticsCursor(
      verified.review.verificationCursor,
      verified.root,
      verified.binding,
    ).phase !== "done" ||
    verified.root.source.rootSha256 !== binding.sourceRootSha256
  )
    throw conflict();
  if (
    job.finishOrdinal > ctx.root.totalCount ||
    (job.state === "complete" &&
      (job.finishOrdinal !== ctx.root.totalCount || job.finishHash !== ctx.root.inventorySha256))
  )
    throw conflict();
  if (options.current && (await head(env, org, ctx)) !== id) throw conflict();
  return { job, binding, source: ctx, verification: verified };
}
export async function readSourceMappingPublication(env: AppBindings, org: string, id: string) {
  const { job, binding, source: ctx } = await openSourceMappingPublication(env, org, id);
  const currentPublicationId = await head(env, org, ctx);
  if (!currentPublicationId) throw conflict();
  return c.sourceMappingPublicationReceipt.parse({
    ...binding,
    state: job.state,
    current: currentPublicationId === id,
    currentPublicationId,
  });
}
export async function admitSourceMappingPublication(
  env: AppBindings,
  org: string,
  input: c.SourceMappingPublicationBinding,
) {
  assertLiveService(env);
  const binding = Object.freeze(c.sourceMappingPublicationBinding.parse(input));
  const fenceOwner = async () => {
    const row = await env.DB.prepare(
      "SELECT organization_id FROM source_mapping_publication_fence WHERE id=? LIMIT 1",
    )
      .bind(binding.publicationId)
      .first<{ organization_id: string }>();
    assertLiveService(env);
    return row?.organization_id;
  };
  const fenced = await fenceOwner();
  if (fenced !== undefined) throw fenced === org ? conflict() : missing();
  const old = await ownedJob(env, org, binding.publicationId);
  if (old) {
    if (!matches(old, binding)) throw conflict();
    return readSourceMappingPublication(env, org, binding.publicationId);
  }
  const ctx = await source(env, org, binding.sourceJournalId, binding.sourceRootSha256),
    [box] = await createDb(env.DB)
      .select({ id: mailbox.id })
      .from(mailbox)
      .where(and(eq(mailbox.id, binding.mailboxId), eq(mailbox.organizationId, org)))
      .limit(1);
  if (!box) throw new HTTPException(404, { message: "Mailbox not found." });
  const verified = await openMappingVerification(env, org, binding.mappingReviewId),
    r = verified.review,
    s = ctx.job;
  if (
    binding.mailboxId !== s.mailboxId ||
    r.sourceJournalId !== s.id ||
    r.rootSha256 !== binding.mappingRootSha256 ||
    verified.root.source.rootSha256 !== binding.sourceRootSha256 ||
    r.verificationState !== "verified" ||
    r.verificationRevision !== binding.verifiedIndexRevision ||
    !r.verificationCursor
  )
    throw conflict();
  const semantic = decodeImportMappingSemanticsCursor(
    r.verificationCursor,
    verified.root,
    verified.binding,
  );
  if (semantic.phase !== "done") throw conflict();
  let predecessor: Job | null = null;
  if (binding.predecessorPublicationId !== null) {
    predecessor = await ownedJob(env, org, binding.predecessorPublicationId);
    if (
      !predecessor ||
      predecessor.sourceJournalId !== s.id ||
      predecessor.mailboxId !== s.mailboxId
    )
      throw missing();
    if (predecessor.mappingReviewId === null) {
      if (!legacy(predecessor, ctx)) throw conflict();
    } else {
      const prev = decode(predecessor);
      if (prev.sourceRootSha256 !== binding.sourceRootSha256) throw conflict();
    }
  }
  if ((await head(env, org, ctx)) !== binding.predecessorPublicationId) throw conflict();
  const serialized = metadata(binding),
    guard = `SELECT 1 FROM mail_source_job s JOIN mailbox b ON b.id=s.mailbox_id AND b.organization_id=s.organization_id
  JOIN import_mapping_review r ON r.source_journal_id=s.id AND r.organization_id=s.organization_id
  WHERE s.id=? AND s.organization_id=? AND s.mailbox_id=? AND s.root=? AND s.publication_head_id IS ?
  AND s.state='source_verified' AND s.items_state='verified' AND s.verified_files=? AND s.verified_bytes=? AND s.inventory_hash=? AND s.verified_items=? AND s.ready_items=? AND s.rejected_items=? AND s.items_hash=?
  AND r.id=? AND r.root_sha256=? AND r.root=? AND r.state='declared' AND r.revision=? AND r.verification_state='verified' AND r.verification_revision=? AND r.verification_cursor=?
  AND (SELECT COUNT(*) FROM import_mapping_index i WHERE i.organization_id=r.organization_id AND i.review_id=r.id AND i.kind='catalog')=?
  AND (SELECT COUNT(*) FROM import_mapping_index i WHERE i.organization_id=r.organization_id AND i.review_id=r.id AND i.kind='rule-field')=?
  AND NOT EXISTS(SELECT 1 FROM import_mapping_index i WHERE i.organization_id=r.organization_id AND i.review_id=r.id AND (i.kind='metadata-id-page' OR i.inserted_revision>r.verification_revision))
  AND NOT EXISTS(SELECT 1 FROM import_mapping_index i LEFT JOIN mail_category c ON c.id=i.category_id AND c.organization_id=i.organization_id
    WHERE i.organization_id=r.organization_id AND i.review_id=r.id AND i.category_id IS NOT NULL AND (c.id IS NULL OR c.name IS NOT i.category_name OR c.description IS NOT i.category_description OR c.color IS NOT i.category_color))
  AND NOT EXISTS(SELECT 1 FROM source_mapping_publication_fence f WHERE f.id=?)
  AND ${predecessor ? "EXISTS(SELECT 1 FROM mail_import_job p WHERE p.id=? AND p.organization_id=s.organization_id AND p.source_journal_id=s.id AND p.mailbox_id=s.mailbox_id AND p.metadata=?)" : "NOT EXISTS(SELECT 1 FROM mail_import_job p WHERE p.organization_id=s.organization_id AND p.source_journal_id=s.id AND NOT (p.id=? AND p.metadata=?))"}`,
    args = [
      s.id,
      org,
      s.mailboxId,
      s.root,
      binding.predecessorPublicationId,
      s.verifiedFiles,
      s.verifiedBytes,
      s.inventoryHash,
      s.verifiedItems,
      s.readyItems,
      s.rejectedItems,
      s.itemsHash,
      r.id,
      r.rootSha256,
      Uint8Array.from(r.root).buffer,
      r.revision,
      r.verificationRevision,
      Uint8Array.from(r.verificationCursor).buffer,
      verified.root.catalog.records,
      semantic.ruleFieldCount,
      binding.publicationId,
      ...(predecessor
        ? [predecessor.id, predecessor.metadata]
        : [binding.publicationId, serialized]),
    ];
  assertLiveService(env);
  let writeFailed = false;
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO mail_import_job(id,organization_id,mailbox_id,source_journal_id,mapping_review_id,mapping_root_sha256,mapping_index_revision,predecessor_publication_id,name,source,expected_count,metadata,state,created_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,'active',? WHERE EXISTS(${guard}) ON CONFLICT DO NOTHING`).bind(
        binding.publicationId,
        org,
        s.mailboxId,
        s.id,
        r.id,
        r.rootSha256,
        r.verificationRevision,
        binding.predecessorPublicationId,
        s.name,
        ctx.root.source,
        ctx.root.readyCount,
        serialized,
        new Date().toISOString(),
        ...args,
      ),
      env.DB.prepare(
        `UPDATE mail_source_job SET publication_head_id=? WHERE id=? AND organization_id=? AND EXISTS(${guard}) AND EXISTS(SELECT 1 FROM mail_import_job j WHERE j.id=? AND j.organization_id=? AND j.source_journal_id=? AND j.metadata=?)`,
      ).bind(
        binding.publicationId,
        s.id,
        org,
        ...args,
        binding.publicationId,
        org,
        s.id,
        serialized,
      ),
    ]);
  } catch {
    writeFailed = true;
  }
  assertLiveService(env);
  let saved = await ownedJob(env, org, binding.publicationId);
  if (!saved) {
    const owner = await fenceOwner();
    if (owner !== undefined) throw owner === org ? conflict() : missing();
    const collision = await env.DB.prepare(
      "SELECT organization_id FROM mail_import_job WHERE id=? LIMIT 1",
    )
      .bind(binding.publicationId)
      .first<{ organization_id: string }>();
    assertLiveService(env);
    if (collision && collision.organization_id !== org) throw missing();
    // A same-owner writer may commit between the owned probe and occupancy
    // read. Recover that exact immutable winner once; never retry a mutation.
    if (collision) saved = await ownedJob(env, org, binding.publicationId);
    if (!saved) {
      if (writeFailed)
        throw new HTTPException(503, {
          message:
            "Publication admission was not confirmed. Read this same publication ID before explicitly retrying.",
        });
      throw conflict();
    }
  }
  if (!matches(saved, binding)) throw conflict();
  return readSourceMappingPublication(env, org, binding.publicationId);
}
