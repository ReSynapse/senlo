/** Independent mapped finish-prefix proof. Source identity and immutable
 * execution/entry byte proofs run separately; current mail edits/deletion never
 * invalidate retained completed history. No application imports. */
import { createHash } from "node:crypto";
import type { z } from "zod";
import { offlineMappingSourceRootSchema } from "./import-mapping.ts";
import { offlineMappedSourcePublication } from "./source-publications.ts";
import { sourceMappedPublicationEntryMetadata } from "./source-execution-codecs.ts";
import { SOURCE_FIXTURE_INVENTORY_START } from "./source-fixture.ts";
function invalid(): never {
  throw new Error("invalid_source_publication_finish");
}
function next(previous: string, id: string, fingerprint: string) {
  const bytes = Buffer.from(JSON.stringify({ fingerprint, id })),
    length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return createHash("sha256")
    .update(Buffer.from(previous, "hex"))
    .update(length)
    .update(bytes)
    .digest("hex");
}
function text(value: unknown): string {
  if (typeof value !== "string") invalid();
  const decoded: unknown = JSON.parse(value);
  if (typeof decoded !== "string") invalid();
  return decoded;
}
type Job = {
  id: string;
  state: string;
  finish_ordinal: number;
  finish_hash: string | null;
  finish_bytes: number;
};
export async function auditOfflineSourcePublicationFinish(
  db: D1Database,
  held: () => Promise<void>,
  organizationId: string,
  storedRoot: string,
  job: Job,
  binding: z.output<typeof offlineMappedSourcePublication>,
) {
  const root = offlineMappingSourceRootSchema.parse(JSON.parse(storedRoot));
  if (job.state === "active") {
    if (job.finish_ordinal !== 0 || job.finish_hash !== null || job.finish_bytes !== 0) invalid();
    return;
  }
  if (
    !["finishing", "complete"].includes(job.state) ||
    !Number.isSafeInteger(job.finish_ordinal) ||
    job.finish_ordinal < 0 ||
    job.finish_ordinal > root.totalCount ||
    !Number.isSafeInteger(job.finish_bytes) ||
    job.finish_bytes < 0 ||
    typeof job.finish_hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(job.finish_hash)
  )
    invalid();
  if (
    job.state === "complete" &&
    (job.finish_ordinal !== root.totalCount || job.finish_hash !== root.inventorySha256)
  )
    invalid();
  await held();
  const count = await db
    .prepare("SELECT count(*) n FROM mail_import_entry WHERE job_id=?")
    .bind(job.id)
    .first<{ n: number }>();
  if (count?.n !== root.readyCount) invalid();
  if (
    await db
      .prepare(
        "SELECT e.id FROM mail_import_entry e LEFT JOIN mail_source_item i ON i.id=e.source_item_id AND i.organization_id=e.organization_id AND i.job_id=? LEFT JOIN source_mapping_execution x ON x.id=e.source_mapping_execution_id AND x.organization_id=e.organization_id AND x.publication_id=e.job_id AND x.source_item_id=e.source_item_id WHERE e.job_id=? AND (e.organization_id!=? OR i.id IS NULL OR x.id IS NULL OR x.state!='prepared' OR e.protocol_version!=3 OR e.state NOT IN ('imported','duplicate') OR e.source_metadata_verified!=1 OR e.source_snapshot_verified!=1) LIMIT 1",
      )
      .bind(binding.sourceJournalId, job.id, organizationId)
      .first()
  )
    invalid();
  let ordinal = 0,
    ready = 0,
    rejected = 0,
    inventory = SOURCE_FIXTURE_INVENTORY_START,
    logicalBytes = 0;
  for (;;) {
    await held();
    const row = await db
      .prepare(
        "SELECT i.id,i.ordinal,i.source_key,i.sha256,i.state,CASE WHEN typeof(i.preview)='text' AND length(CAST(i.preview AS BLOB))<=8192 THEN json_quote(i.preview) ELSE '!' END preview_json,e.id entry_id,e.source_record_id,e.source_ordinal,e.source_fingerprint,e.source_key entry_key,CASE WHEN typeof(e.metadata)='text' AND length(CAST(e.metadata AS BLOB))<=16384 THEN json_quote(e.metadata) ELSE '!' END metadata_json,x.id execution_id,x.revision execution_revision,x.projection_sha256 FROM mail_source_item i LEFT JOIN mail_import_entry e ON e.job_id=? AND e.source_item_id=i.id AND e.organization_id=i.organization_id LEFT JOIN source_mapping_execution x ON x.id=e.source_mapping_execution_id AND x.organization_id=e.organization_id AND x.publication_id=e.job_id AND x.source_item_id=i.id WHERE i.job_id=? AND i.organization_id=? AND i.ordinal>=? ORDER BY i.ordinal LIMIT 1",
      )
      .bind(job.id, binding.sourceJournalId, organizationId, ordinal)
      .first<Record<string, unknown>>();
    if (!row) break;
    if (
      row.ordinal !== ordinal ||
      row.state !== "verified" ||
      typeof row.id !== "string" ||
      typeof row.source_key !== "string" ||
      typeof row.sha256 !== "string" ||
      ordinal >= root.totalCount
    )
      invalid();
    const preview: unknown = JSON.parse(text(row.preview_json));
    if (!preview || typeof preview !== "object" || !("issue" in preview)) invalid();
    if (preview.issue !== null) {
      if (
        ![
          "missing_content",
          "encrypted_source",
          "unsupported_format",
          "invalid_metadata",
          "too_large",
        ].includes(String(preview.issue)) ||
        row.entry_id !== null
      )
        invalid();
      rejected++;
    } else {
      ready++;
      if (
        typeof row.entry_id !== "string" ||
        row.source_record_id !== row.id ||
        row.source_ordinal !== ordinal ||
        row.source_fingerprint !== row.sha256 ||
        row.entry_key !== row.source_key
      )
        invalid();
      const metadata = sourceMappedPublicationEntryMetadata.parse(
        JSON.parse(text(row.metadata_json)),
      );
      for (const key of Object.keys(binding) as (keyof typeof binding)[])
        if (key !== "format" && metadata[key] !== binding[key]) invalid();
      if (
        metadata.sourceItemId !== row.id ||
        metadata.ordinal !== ordinal ||
        metadata.fingerprint !== row.sha256 ||
        metadata.executionId !== row.execution_id ||
        metadata.executionRevision !== row.execution_revision ||
        metadata.projectionSha256 !== row.projection_sha256
      )
        invalid();
      if (ordinal < job.finish_ordinal) {
        logicalBytes += metadata.logicalBytes;
        if (!Number.isSafeInteger(logicalBytes)) invalid();
      }
    }
    if (ordinal < job.finish_ordinal) inventory = next(inventory, row.source_key, row.sha256);
    ordinal++;
  }
  if (
    ordinal !== root.totalCount ||
    ready !== root.readyCount ||
    rejected !== root.rejectedCount ||
    inventory !== job.finish_hash ||
    logicalBytes !== job.finish_bytes
  )
    invalid();
  await held();
}
