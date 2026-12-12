/** Source publication write authority. SQL expressions passed here are trusted
 * source text, never request input. Historical receipt reads do not need a head. */
import { sql } from "drizzle-orm";
import { sourcePublicationJobMetadata } from "../core/contracts/mail-source-publication.ts";
import type { mailImportJob } from "./db/schema/index.ts";

export function isLegacySourcePublication(job: typeof mailImportJob.$inferSelect) {
  if (
    job.sourceJournalId === null ||
    job.id !== job.sourceJournalId ||
    job.mappingReviewId !== null ||
    job.mappingRootSha256 !== null ||
    job.mappingIndexRevision !== null ||
    job.predecessorPublicationId !== null
  )
    return false;
  try {
    const metadata = sourcePublicationJobMetadata.parse(JSON.parse(job.metadata));
    return metadata.sourceJournalId === job.sourceJournalId;
  } catch {
    return false;
  }
}

const eligible = `(__publication_job.source_journal_id IS NULL OR (
  json_valid(__publication_job.metadata)
  AND ((
    __publication_job.id=__publication_job.source_journal_id
    AND __publication_job.mapping_review_id IS NULL AND __publication_job.mapping_root_sha256 IS NULL
    AND __publication_job.mapping_index_revision IS NULL AND __publication_job.predecessor_publication_id IS NULL
    AND json_extract(__publication_job.metadata,'$.format')='senlo-source-publication-v2'
    AND json_extract(__publication_job.metadata,'$.sourceJournalId')=__publication_job.source_journal_id
  ) OR (
    __publication_job.mapping_review_id IS NOT NULL AND __publication_job.mapping_root_sha256 IS NOT NULL
    AND __publication_job.mapping_index_revision>0
    AND json_extract(__publication_job.metadata,'$.format')='senlo-source-publication-v3'
    AND json_extract(__publication_job.metadata,'$.publicationId')=__publication_job.id
    AND json_extract(__publication_job.metadata,'$.sourceJournalId')=__publication_job.source_journal_id
    AND json_extract(__publication_job.metadata,'$.mailboxId')=__publication_job.mailbox_id
    AND json_extract(__publication_job.metadata,'$.mappingReviewId')=__publication_job.mapping_review_id
    AND json_extract(__publication_job.metadata,'$.mappingRootSha256')=__publication_job.mapping_root_sha256
    AND json_extract(__publication_job.metadata,'$.verifiedIndexRevision')=__publication_job.mapping_index_revision
    AND json_extract(__publication_job.metadata,'$.predecessorPublicationId') IS __publication_job.predecessor_publication_id
    AND EXISTS(SELECT 1 FROM import_mapping_review __publication_review
      WHERE __publication_review.id=__publication_job.mapping_review_id
      AND __publication_review.organization_id=__publication_job.organization_id
      AND __publication_review.source_journal_id=__publication_job.source_journal_id
      AND __publication_review.root_sha256=__publication_job.mapping_root_sha256
      AND __publication_review.state='declared' AND __publication_review.verification_state='verified'
      AND __publication_review.verification_revision=__publication_job.mapping_index_revision
      AND __publication_review.verification_cursor IS NOT NULL)
  ))
  AND EXISTS(SELECT 1 FROM mail_source_job __publication_source
    JOIN mailbox __publication_mailbox ON __publication_mailbox.id=__publication_source.mailbox_id
      AND __publication_mailbox.organization_id=__publication_source.organization_id
    WHERE __publication_source.id=__publication_job.source_journal_id
      AND __publication_source.organization_id=__publication_job.organization_id
      AND __publication_source.mailbox_id=__publication_job.mailbox_id
      AND __publication_source.publication_head_id=__publication_job.id
      AND __publication_source.state='source_verified' AND __publication_source.items_state='verified'
      AND __publication_job.source=json_extract(__publication_source.root,'$.source')
      AND __publication_job.expected_count=json_extract(__publication_source.root,'$.readyCount')
      AND __publication_source.verified_files=json_extract(__publication_source.root,'$.sourceFileCount')
      AND __publication_source.verified_bytes=json_extract(__publication_source.root,'$.sourceBytes')
      AND __publication_source.inventory_hash=json_extract(__publication_source.root,'$.sourceFilesSha256')
      AND __publication_source.verified_items=json_extract(__publication_source.root,'$.totalCount')
      AND __publication_source.ready_items=json_extract(__publication_source.root,'$.readyCount')
      AND __publication_source.rejected_items=json_extract(__publication_source.root,'$.rejectedCount')
      AND __publication_source.items_hash=json_extract(__publication_source.root,'$.inventorySha256')
  )))`;

export function sourcePublicationHeadSql(jobExpression: string, organizationExpression: string) {
  return `EXISTS(SELECT 1 FROM mail_import_job __publication_job
    WHERE __publication_job.id=(${jobExpression}) AND __publication_job.organization_id=(${organizationExpression})
      AND ${eligible})`;
}

export function sourcePublicationHeadCondition(jobId: string, organizationId: string) {
  return sql`EXISTS(SELECT 1 FROM mail_import_job __publication_job
    WHERE __publication_job.id=${jobId} AND __publication_job.organization_id=${organizationId}
      AND ${sql.raw(eligible)})`;
}
