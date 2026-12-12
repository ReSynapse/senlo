/** Captured source/review proof for mapped finish/checkpoint writes. */
import { sql } from "drizzle-orm";
import type { openSourceMappingPublication } from "./source-mapping-publication.ts";
type Context = Awaited<ReturnType<typeof openSourceMappingPublication>>;
export function sourceMappingPublicationCondition(
  ctx: Context,
  state: "active" | "finishing" = "active",
) {
  const {
    job: j,
    binding: b,
    source: { job: s },
    verification: { review: r },
  } = ctx;
  return sql`EXISTS(SELECT 1 FROM mail_import_job __mapped_job
    JOIN mail_source_job __mapped_source ON __mapped_source.id=__mapped_job.source_journal_id AND __mapped_source.organization_id=__mapped_job.organization_id
    JOIN mailbox __mapped_box ON __mapped_box.id=__mapped_source.mailbox_id AND __mapped_box.organization_id=__mapped_source.organization_id
    JOIN import_mapping_review __mapped_review ON __mapped_review.id=__mapped_job.mapping_review_id AND __mapped_review.organization_id=__mapped_job.organization_id AND __mapped_review.source_journal_id=__mapped_source.id
    WHERE __mapped_job.id=${j.id} AND __mapped_job.organization_id=${j.organizationId} AND __mapped_job.mailbox_id=${j.mailboxId} AND __mapped_job.metadata=${j.metadata} AND __mapped_job.state=${state}
      AND __mapped_job.source_journal_id=${s.id} AND __mapped_job.source=${j.source} AND __mapped_job.expected_count=${j.expectedCount}
      AND __mapped_job.mapping_review_id=${b.mappingReviewId} AND __mapped_job.mapping_root_sha256=${b.mappingRootSha256} AND __mapped_job.mapping_index_revision=${b.verifiedIndexRevision} AND __mapped_job.predecessor_publication_id IS ${b.predecessorPublicationId}
      AND __mapped_source.publication_head_id=__mapped_job.id AND __mapped_source.mailbox_id=__mapped_job.mailbox_id AND __mapped_source.root=${s.root} AND __mapped_source.state='source_verified' AND __mapped_source.items_state='verified'
      AND __mapped_source.verified_files=${s.verifiedFiles} AND __mapped_source.verified_bytes=${s.verifiedBytes} AND __mapped_source.inventory_hash=${s.inventoryHash} AND __mapped_source.verified_items=${s.verifiedItems} AND __mapped_source.ready_items=${s.readyItems} AND __mapped_source.rejected_items=${s.rejectedItems} AND __mapped_source.items_hash IS ${s.itemsHash}
      AND __mapped_review.root_sha256=${r.rootSha256} AND __mapped_review.root=${r.root} AND __mapped_review.state='declared' AND __mapped_review.revision=${r.revision} AND __mapped_review.verification_state='verified' AND __mapped_review.verification_revision=${r.verificationRevision} AND __mapped_review.verification_cursor=${r.verificationCursor}
  )`;
}
