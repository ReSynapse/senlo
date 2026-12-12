/** Independent permanent UUID denial history. A fence is never admission,
 * current review/category authority, or permission to execute restored work. */
import { z } from "zod";
import { offlineSourceRootHash } from "./source-profile.ts";

const uuid = z.uuid(),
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
const bindingSchema = z
  .object({
    format: z.literal("senlo-source-publication-abandonment-v1"),
    publicationId: uuid,
    sourceJournalId: uuid,
    sourceRootSha256: hash,
    mailboxId: z.string().min(1).max(64).refine(wellFormed),
    mappingReviewId: uuid,
    mappingRootSha256: hash,
    verifiedIndexRevision: z.number().int().positive().safe(),
    predecessorPublicationId: uuid.nullable(),
  })
  .strict()
  .refine((value) => value.publicationId !== value.predecessorPublicationId);
function invalid(): never {
  throw new Error("invalid_source_publication_fence");
}
function text(value: unknown): string {
  if (typeof value !== "string") invalid();
  const decoded: unknown = JSON.parse(value);
  if (typeof decoded !== "string") invalid();
  return decoded;
}
// Quoted projections preserve embedded NUL and bound transferred strings before
// Node SQLite/D1 materializes them. One retained fence is audited at a time.
function quoted(column: string, bytes: number) {
  return `CASE WHEN typeof(${column})='text' AND length(CAST(${column} AS BLOB))<=${bytes} THEN json_quote(${column}) ELSE '!' END`;
}
export async function auditOfflineSourcePublicationFences(
  db: D1Database,
  held: () => Promise<void>,
) {
  await held();
  if (
    await db
      .prepare(
        "SELECT f.id FROM source_mapping_publication_fence f LEFT JOIN organization o ON o.id=f.organization_id WHERE o.id IS NULL OR EXISTS(SELECT 1 FROM mail_import_job j WHERE j.id=f.id) LIMIT 1",
      )
      .first()
  )
    invalid();
  let after: string | undefined;
  for (;;) {
    await held();
    const statement = db.prepare(`SELECT CAST(f._rowid_ AS TEXT) rid,
      ${quoted("f.id", 36)} id,${quoted("f.organization_id", 4096)} owner,
      ${quoted("f.source_journal_id", 36)} source_id,${quoted("f.mailbox_id", 256)} mailbox_id,
      CASE WHEN typeof(f.binding)='text' AND length(CAST(f.binding AS BLOB))<=8192 THEN hex(CAST(f.binding AS BLOB)) ELSE NULL END binding,${quoted("f.created_at", 64)} created_at,
      s.id IS NOT NULL source_present,${quoted("s.organization_id", 4096)} source_owner,
      ${quoted("s.mailbox_id", 256)} source_mailbox,${quoted("s.root", 65536)} source_root,
      b.id IS NOT NULL mailbox_present,${quoted("b.organization_id", 4096)} mailbox_owner
      FROM source_mapping_publication_fence f LEFT JOIN mail_source_job s ON s.id=f.source_journal_id
      LEFT JOIN mailbox b ON b.id=f.mailbox_id ${after === undefined ? "" : "WHERE f._rowid_>CAST(? AS INTEGER)"} ORDER BY f._rowid_ LIMIT 1`);
    const row = await (after === undefined ? statement : statement.bind(after)).first<{
      rid: string;
      id: string;
      owner: string;
      source_id: string;
      mailbox_id: string;
      binding: string;
      created_at: string;
      source_present: number;
      source_owner: string;
      source_mailbox: string;
      source_root: string;
      mailbox_present: number;
      mailbox_owner: string;
    }>();
    if (!row) break;
    after = row.rid;
    if (typeof row.binding !== "string" || !/^(?:[A-F0-9]{2})*$/.test(row.binding)) invalid();
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        Buffer.from(row.binding, "hex"),
      ),
      binding = bindingSchema.parse(JSON.parse(raw)),
      owner = text(row.owner);
    if (
      JSON.stringify(binding) !== raw ||
      binding.publicationId !== text(row.id) ||
      binding.sourceJournalId !== text(row.source_id) ||
      binding.mailboxId !== text(row.mailbox_id) ||
      !z.iso.datetime().safeParse(text(row.created_at)).success
    )
      invalid();
    if (
      row.source_present &&
      (text(row.source_owner) !== owner ||
        text(row.source_mailbox) !== binding.mailboxId ||
        offlineSourceRootHash(text(row.source_root)) !== binding.sourceRootSha256)
    )
      invalid();
    if (row.mailbox_present && text(row.mailbox_owner) !== owner) invalid();
    // No live review/category/predecessor/head is required. Deleted logical
    // source/mailbox targets retain denial-only identity history until org deletion.
  }
  await held();
}
