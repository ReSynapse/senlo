/** Recheck the complete bounded finish page after all asynchronous reads. */
import { sql } from "drizzle-orm";
import type { mailImportEntry, mailSourceItem } from "./db/schema/index.ts";
type Item = typeof mailSourceItem.$inferSelect;
type Entry = typeof mailImportEntry.$inferSelect;
export function sourcePublicationFinishPageCondition(
  org: string,
  publicationId: string,
  sourceId: string,
  page: Array<{ item: Item; entry: Entry | null }>,
) {
  // Capturing one JSON page avoids multiplying D1's bind count by page size.
  // Stored JSON fields stay strings, preserving their exact escaped UTF-16.
  const captured = JSON.stringify(
    page.map(({ item: i, entry: e }) => [
      i.id,
      i.ordinal,
      i.sourceKey,
      i.size,
      i.sha256,
      i.chunks,
      i.receivedMask,
      i.state,
      i.preview,
      i.sourceFileId,
      i.metadataFileId,
      e
        ? [
            e.id,
            e.protocolVersion,
            e.sourceRecordId,
            e.sourceOrdinal,
            e.sourceFingerprint,
            e.sourceKey,
            e.sourceMetadataVerified ? 1 : 0,
            e.sourceSnapshotVerified ? 1 : 0,
            e.state,
            e.mailId,
            e.metadata,
            e.sourceMappingExecutionId,
            e.sha256,
            e.size,
            e.folder,
            e.originFolder,
            e.receivedAt,
            e.unread ? 1 : 0,
            e.starred ? 1 : 0,
            e.filename,
            e.sourceItemId,
          ]
        : null,
    ]),
  );
  return sql`NOT EXISTS(
    SELECT 1 FROM json_each(${captured}) captured
    LEFT JOIN mail_source_item item ON item.id=json_extract(captured.value,'$[0]') AND item.organization_id=${org} AND item.job_id=${sourceId}
    LEFT JOIN mail_import_entry entry ON entry.source_item_id=item.id AND entry.organization_id=item.organization_id AND entry.job_id=${publicationId}
    LEFT JOIN mail owned_mail ON owned_mail.id=entry.mail_id AND owned_mail.organization_id=entry.organization_id AND owned_mail.mailbox_id=(SELECT mailbox_id FROM mail_import_job WHERE id=${publicationId} AND organization_id=${org})
    WHERE item.id IS NULL
      OR item.ordinal IS NOT json_extract(captured.value,'$[1]')
      OR item.source_key IS NOT json_extract(captured.value,'$[2]')
      OR item.size IS NOT json_extract(captured.value,'$[3]')
      OR item.sha256 IS NOT json_extract(captured.value,'$[4]')
      OR item.chunks IS NOT json_extract(captured.value,'$[5]')
      OR item.received_mask IS NOT json_extract(captured.value,'$[6]')
      OR item.state IS NOT json_extract(captured.value,'$[7]')
      OR item.preview IS NOT json_extract(captured.value,'$[8]')
      OR item.source_file_id IS NOT json_extract(captured.value,'$[9]')
      OR item.metadata_file_id IS NOT json_extract(captured.value,'$[10]')
      OR CASE WHEN json_type(captured.value,'$[11]')='null' THEN entry.id IS NOT NULL ELSE
        entry.id IS NOT json_extract(captured.value,'$[11][0]')
        OR entry.protocol_version IS NOT json_extract(captured.value,'$[11][1]')
        OR entry.source_record_id IS NOT json_extract(captured.value,'$[11][2]')
        OR entry.source_ordinal IS NOT json_extract(captured.value,'$[11][3]')
        OR entry.source_fingerprint IS NOT json_extract(captured.value,'$[11][4]')
        OR entry.source_key IS NOT json_extract(captured.value,'$[11][5]')
        OR entry.source_metadata_verified IS NOT json_extract(captured.value,'$[11][6]')
        OR entry.source_snapshot_verified IS NOT json_extract(captured.value,'$[11][7]')
        OR entry.state IS NOT json_extract(captured.value,'$[11][8]')
        OR entry.mail_id IS NOT json_extract(captured.value,'$[11][9]')
        OR entry.metadata IS NOT json_extract(captured.value,'$[11][10]')
        OR entry.source_mapping_execution_id IS NOT json_extract(captured.value,'$[11][11]')
        OR entry.sha256 IS NOT json_extract(captured.value,'$[11][12]')
        OR entry.size IS NOT json_extract(captured.value,'$[11][13]')
        OR entry.folder IS NOT json_extract(captured.value,'$[11][14]')
        OR entry.origin_folder IS NOT json_extract(captured.value,'$[11][15]')
        OR entry.received_at IS NOT json_extract(captured.value,'$[11][16]')
        OR entry.unread IS NOT json_extract(captured.value,'$[11][17]')
        OR entry.starred IS NOT json_extract(captured.value,'$[11][18]')
        OR entry.filename IS NOT json_extract(captured.value,'$[11][19]')
        OR entry.source_item_id IS NOT json_extract(captured.value,'$[11][20]')
        OR owned_mail.id IS NULL END
  )`;
}
