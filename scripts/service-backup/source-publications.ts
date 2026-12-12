/** Independent retained publication history integrity. This is not admission,
 * current category authority, projection or permission to execute restored work.
 * The caller must also run the independent mapping/index replay audit. */
import { z } from "zod";
import { LIMITS } from "./format.ts";
import { auditOfflineSourcePublicationFences } from "./source-publication-fences.ts";
import { offlineMappingBytes, offlineMappingRoot } from "./import-mapping.ts";
import {
  offlineSourceRootHash,
  offlineStoredFolderMappingHash,
  verifyOfflineLegacySourcePublication,
} from "./source-profile.ts";

const id = z.uuid(),
  hash = z.string().regex(/^[a-f0-9]{64}$/);
function wellFormed(value: string) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}
export const offlineMappedSourcePublication = z
  .object({
    format: z.literal("senlo-source-publication-v3"),
    publicationId: id,
    sourceJournalId: id,
    sourceRootSha256: hash,
    mailboxId: z.string().min(1).max(64).refine(wellFormed),
    mappingReviewId: id,
    mappingRootSha256: hash,
    verifiedIndexRevision: z.number().int().positive().safe(),
    predecessorPublicationId: id.nullable(),
  })
  .strict()
  .refine((value) => value.predecessorPublicationId !== value.publicationId);

function invalid(): never {
  throw new Error("invalid_source_publication_history");
}
// SQLite's Node TEXT result can truncate embedded NUL. Project strings as JSON
// before transfer, then recover the exact original value before any comparison.
function nullableText(value: unknown): string | null {
  if (typeof value !== "string") invalid();
  const decoded: unknown = JSON.parse(value);
  if (decoded !== null && typeof decoded !== "string") invalid();
  return decoded;
}
function requiredText(value: unknown): string {
  const decoded = nullableText(value);
  if (decoded === null) invalid();
  return decoded;
}
type Source = {
  rid: string;
  id: string;
  organization_json: string;
  mailbox_json: string;
  root: string;
  folder_mapping: string | null;
  publication_head_id: string | null;
  publications: number;
};
type Job = {
  rid: string;
  id: string;
  mailbox_json: string;
  metadata: string;
  mapping_review_id: string | null;
  mapping_root_sha256: string | null;
  mapping_index_revision: number | null;
  predecessor_publication_id: string | null;
  state: string;
  finish_ordinal: number;
  finish_hash: string | null;
  finish_bytes: number;
};
const jobProjection =
  "CAST(_rowid_ AS TEXT) rid,json_quote(id) id,json_quote(mailbox_id) mailbox_json,CASE WHEN typeof(metadata)='text' AND length(CAST(metadata AS BLOB))<=16384 THEN json_quote(metadata) ELSE '!' END metadata,json_quote(mapping_review_id) mapping_review_id,json_quote(mapping_root_sha256) mapping_root_sha256,mapping_index_revision,json_quote(predecessor_publication_id) predecessor_publication_id,json_quote(state) state,finish_ordinal,finish_hash,finish_bytes";

/** One source and one publication at a time; head traversal retains only a count
 * and one ID. Count equality proves every independently audited job is in the
 * sole retained chain, including older publications after a successor is added.
 */
export async function auditOfflineSourcePublications(db: D1Database, held: () => Promise<void>) {
  await auditOfflineSourcePublicationFences(db, held);
  await held();
  if (
    await db
      .prepare(
        "SELECT j.id FROM mail_import_job j LEFT JOIN mail_source_job s ON s.id=j.source_journal_id AND s.organization_id=j.organization_id AND s.mailbox_id=j.mailbox_id LEFT JOIN mailbox b ON b.id=s.mailbox_id AND b.organization_id=s.organization_id WHERE (j.source_journal_id IS NULL AND (j.mapping_review_id IS NOT NULL OR j.mapping_root_sha256 IS NOT NULL OR j.mapping_index_revision IS NOT NULL OR j.predecessor_publication_id IS NOT NULL)) OR (j.source_journal_id IS NOT NULL AND (s.id IS NULL OR b.id IS NULL OR s.state!='source_verified' OR s.items_state!='verified' OR j.source IS NOT json_extract(s.root,'$.source') OR j.expected_count IS NOT json_extract(s.root,'$.readyCount') OR s.verified_files IS NOT json_extract(s.root,'$.sourceFileCount') OR s.verified_bytes IS NOT json_extract(s.root,'$.sourceBytes') OR s.verified_items IS NOT json_extract(s.root,'$.totalCount') OR s.ready_items IS NOT json_extract(s.root,'$.readyCount') OR s.rejected_items IS NOT json_extract(s.root,'$.rejectedCount') OR s.inventory_hash IS NOT json_extract(s.root,'$.sourceFilesSha256') OR s.items_hash IS NOT json_extract(s.root,'$.inventorySha256'))) LIMIT 1",
      )
      .first()
  )
    invalid();
  let after: string | undefined;
  for (;;) {
    await held();
    const statement = db.prepare(
      `SELECT CAST(s._rowid_ AS TEXT) rid,json_quote(s.id) id,json_quote(s.organization_id) organization_json,json_quote(s.mailbox_id) mailbox_json,CASE WHEN s.folder_mapping IS NULL THEN 'null' WHEN typeof(s.folder_mapping)='text' AND length(CAST(s.folder_mapping AS BLOB))<=4096 THEN json_quote(s.folder_mapping) ELSE '!' END folder_mapping,CASE WHEN typeof(s.root)='text' AND length(CAST(s.root AS BLOB))<=65536 THEN json_quote(s.root) ELSE '!' END root,json_quote(s.publication_head_id) publication_head_id,(SELECT count(*) FROM mail_import_job j WHERE j.source_journal_id=s.id) publications FROM mail_source_job s ${after === undefined ? "" : "WHERE s._rowid_>CAST(? AS INTEGER)"} ORDER BY s._rowid_ LIMIT 1`,
    );
    const source = await (after === undefined ? statement : statement.bind(after)).first<Source>();
    if (!source) break;
    after = source.rid;
    source.id = requiredText(source.id);
    source.root = requiredText(source.root);
    source.folder_mapping = nullableText(source.folder_mapping);
    source.publication_head_id = nullableText(source.publication_head_id);
    offlineStoredFolderMappingHash(source.folder_mapping);
    if (
      !Number.isSafeInteger(source.publications) ||
      source.publications < 0 ||
      source.publications > LIMITS.totalRows
    )
      invalid();
    if ((source.publications === 0) !== (source.publication_head_id === null)) invalid();
    const organizationId: unknown = JSON.parse(source.organization_json),
      mailboxId: unknown = JSON.parse(source.mailbox_json);
    if (typeof organizationId !== "string" || typeof mailboxId !== "string") invalid();
    let publicationAfter: string | undefined,
      audited = 0;
    for (;;) {
      await held();
      const query = db.prepare(
        `SELECT ${jobProjection} FROM mail_import_job WHERE source_journal_id=? AND organization_id=? ${publicationAfter === undefined ? "" : "AND _rowid_>CAST(? AS INTEGER)"} ORDER BY _rowid_ LIMIT 1`,
      );
      const job = await (
        publicationAfter === undefined
          ? query.bind(source.id, organizationId)
          : query.bind(source.id, organizationId, publicationAfter)
      ).first<Job>();
      if (!job) break;
      publicationAfter = job.rid;
      job.id = requiredText(job.id);
      job.metadata = requiredText(job.metadata);
      job.mapping_review_id = nullableText(job.mapping_review_id);
      job.mapping_root_sha256 = nullableText(job.mapping_root_sha256);
      job.predecessor_publication_id = nullableText(job.predecessor_publication_id);
      job.state = requiredText(job.state);
      audited++;
      if (JSON.parse(job.mailbox_json) !== mailboxId) invalid();
      if (job.mapping_review_id === null) {
        if (
          job.mapping_root_sha256 !== null ||
          job.mapping_index_revision !== null ||
          job.predecessor_publication_id !== null
        )
          invalid();
        verifyOfflineLegacySourcePublication({
          sourceId: source.id,
          publicationId: job.id,
          root: source.root,
          folderMapping: source.folder_mapping,
          metadata: job.metadata,
        });
      } else {
        if (typeof job.metadata !== "string" || Buffer.byteLength(job.metadata) > 16384) invalid();
        const metadata = offlineMappedSourcePublication.parse(JSON.parse(job.metadata));
        if (JSON.stringify(metadata) !== job.metadata) invalid();
        if (
          metadata.publicationId !== job.id ||
          metadata.sourceJournalId !== source.id ||
          metadata.sourceRootSha256 !== offlineSourceRootHash(source.root) ||
          metadata.mailboxId !== mailboxId ||
          metadata.mappingReviewId !== job.mapping_review_id ||
          metadata.mappingRootSha256 !== job.mapping_root_sha256 ||
          metadata.verifiedIndexRevision !== job.mapping_index_revision ||
          metadata.predecessorPublicationId !== job.predecessor_publication_id
        )
          invalid();
        const { auditOfflineSourcePublicationFinish } =
          await import("./source-execution-finish.ts");
        await auditOfflineSourcePublicationFinish(
          db,
          held,
          organizationId,
          source.root,
          job,
          metadata,
        );
        await held();
        const review = await db
          .prepare(
            "SELECT CASE WHEN length(root)<=16384 THEN root END root,root_sha256,state,verification_state,verification_revision FROM import_mapping_review WHERE id=? AND organization_id=? AND source_journal_id=? AND state='declared' AND verification_state='verified' AND verification_revision=? AND root_sha256=?",
          )
          .bind(
            job.mapping_review_id,
            organizationId,
            source.id,
            metadata.verifiedIndexRevision,
            metadata.mappingRootSha256,
          )
          .first<{
            root: unknown;
            root_sha256: string;
            state: string;
            verification_state: string;
            verification_revision: number;
          }>();
        if (
          !review ||
          review.state !== "declared" ||
          review.verification_state !== "verified" ||
          review.verification_revision !== metadata.verifiedIndexRevision ||
          review.root_sha256 !== metadata.mappingRootSha256
        )
          invalid();
        const mapping = offlineMappingRoot(offlineMappingBytes(review.root));
        if (
          mapping.sha256 !== metadata.mappingRootSha256 ||
          mapping.root.source.kind !== "source-v2" ||
          mapping.root.source.rootSha256 !== metadata.sourceRootSha256
        )
          invalid();
        await held();
        if (
          await db
            .prepare(
              "SELECT id FROM mail_import_entry WHERE job_id=? AND source_mapping_execution_id IS NULL LIMIT 1",
            )
            .bind(job.id)
            .first()
        )
          invalid();
      }
    }
    if (audited !== source.publications) invalid();
    let cursor = source.publication_head_id,
      traversed = 0;
    while (cursor !== null) {
      if (++traversed > source.publications) invalid();
      await held();
      const row = await db
        .prepare(
          "SELECT json_quote(predecessor_publication_id) predecessor_publication_id FROM mail_import_job WHERE id=? AND source_journal_id=? AND organization_id=? AND mailbox_id=?",
        )
        .bind(cursor, source.id, organizationId, mailboxId)
        .first<{ predecessor_publication_id: string | null }>();
      if (!row) invalid();
      cursor = nullableText(row.predecessor_publication_id);
    }
    if (traversed !== source.publications) invalid();
  }
  await held();
}
