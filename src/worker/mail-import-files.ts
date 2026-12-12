import { workspaceObject } from "./object-encryption.ts";
import { assertStorageAvailable } from "./storage-quota.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { and, eq, or } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { exportMessageSchema } from "../core/contracts/mail-export.ts";
import { MAX_IMPORT_MESSAGE_BYTES } from "../core/contracts/mail-transfer.ts";
import { attachmentBytes, fileBucket } from "./attachments.ts";
import { createDb, type Database } from "./db/client.ts";
import { mailAttachment, mailImportEntry, mailImportFile } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { contentDigest, ownedImport } from "./mail-transfer.ts";

const conflict = () =>
  new HTTPException(409, {
    message: "Import changed or is processing. Refresh its report before staging files.",
  });
async function ownedEntry(db: Database, orgId: string, id: string, jobId?: string) {
  const [entry] = await db
    .select()
    .from(mailImportEntry)
    .where(
      and(
        eq(mailImportEntry.organizationId, orgId),
        eq(mailImportEntry.id, id),
        jobId ? eq(mailImportEntry.jobId, jobId) : undefined,
      ),
    )
    .limit(1);
  if (!entry) throw new HTTPException(404, { message: "Import item not found." });
  return entry;
}
function portableDescriptor(metadata: string) {
  try {
    const wrapper = JSON.parse(metadata) as { format?: unknown; descriptor?: unknown };
    const descriptor = exportMessageSchema.safeParse(wrapper.descriptor);
    if (
      wrapper.format === "senlo-portable-message-v1" &&
      descriptor.success &&
      new Set(descriptor.data.attachments.map((file) => file.id)).size ===
        descriptor.data.attachments.length
    )
      return descriptor.data;
  } catch {
    /* Controlled failure below; never log source metadata. */
  }
  throw new HTTPException(422, { message: "This item has no valid portable attachment manifest." });
}
export async function stagedFiles(db: Database, orgId: string, entryId: string) {
  await ownedEntry(db, orgId, entryId);
  const rows = await db
    .select({ journal: mailImportFile, attachment: mailAttachment })
    .from(mailImportFile)
    .innerJoin(
      mailAttachment,
      and(
        eq(mailAttachment.id, mailImportFile.attachmentId),
        eq(mailAttachment.organizationId, orgId),
        or(eq(mailAttachment.state, "pending"), eq(mailAttachment.state, "ready")),
      ),
    )
    .where(and(eq(mailImportFile.organizationId, orgId), eq(mailImportFile.entryId, entryId)));
  const files = new Map<string, typeof mailAttachment.$inferSelect>();
  for (const row of rows) {
    if (row.journal.sha256 !== row.attachment.sha256 || row.journal.size !== row.attachment.size)
      throw new HTTPException(503, {
        message: "A staged file's integrity record is inconsistent. Restore it before continuing.",
      });
    files.set(row.journal.sourceFileId, row.attachment);
  }
  return files;
}
export async function uploadImportFile(
  env: AppBindings,
  orgId: string,
  jobId: string,
  entryId: string,
  sourceFileId: string,
  bytes: Uint8Array,
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    job = await ownedImport(db, orgId, jobId);
  const entry = await ownedEntry(db, orgId, entryId, jobId);
  if (job.state !== "active" || job.source !== "portable" || entry.state === "rejected")
    throw conflict();
  const descriptor = portableDescriptor(entry.metadata);
  const expected = descriptor.attachments.find((file) => file.id === sourceFileId);
  if (!expected)
    throw new HTTPException(404, {
      message: "Source attachment not found in this item's manifest.",
    });
  if (
    bytes.length > MAX_IMPORT_MESSAGE_BYTES ||
    bytes.length !== expected.size ||
    (await contentDigest(bytes)) !== expected.sha256
  )
    throw new HTTPException(422, {
      message: "Attachment bytes do not match the reviewed portable manifest.",
    });
  let files = await stagedFiles(db, orgId, entryId);
  let file = files.get(sourceFileId);
  if (!file) {
    if (entry.state !== "pending" && entry.state !== "failed") throw conflict();
    await assertStorageAvailable(env, orgId, bytes.length);
    const id = crypto.randomUUID(),
      journalId = crypto.randomUUID();
    // Reserve before upload. A failed/ambiguous object receipt leaves this
    // journal intact; identical retries repair the same private object.
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO mail_attachment
      (id, organization_id, mail_id, object_key, filename, content_type, disposition, content_id, size, sha256, state, created_at)
      SELECT ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'pending', ?
      WHERE EXISTS (SELECT 1 FROM mail_import_entry e JOIN mail_import_job j ON j.id = e.job_id
        WHERE e.id = ? AND e.organization_id = ? AND e.job_id = ? AND e.state IN ('pending', 'failed')
        AND j.organization_id = ? AND j.state = 'active' AND j.source = 'portable')`).bind(
        id,
        orgId,
        `attachments/${id}`,
        expected.filename,
        expected.type,
        expected.disposition,
        expected.contentId,
        expected.size,
        expected.sha256,
        Date.now(),
        entryId,
        orgId,
        jobId,
        orgId,
      ),
      env.DB.prepare(`INSERT INTO mail_import_file (id, organization_id, entry_id, source_file_id, attachment_id, sha256, size)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM mail_attachment WHERE id = ? AND organization_id = ? AND state = 'pending')
      ON CONFLICT(entry_id, source_file_id) DO NOTHING`).bind(
        journalId,
        orgId,
        entryId,
        sourceFileId,
        id,
        expected.sha256,
        expected.size,
        id,
        orgId,
      ),
    ]);
    files = await stagedFiles(db, orgId, entryId);
    file = files.get(sourceFileId);
    if (!file) throw conflict();
  }
  if (
    file.sha256 !== expected.sha256 ||
    file.size !== expected.size ||
    file.filename !== expected.filename ||
    file.type !== expected.type ||
    file.disposition !== expected.disposition ||
    file.contentId !== expected.contentId
  )
    throw new HTTPException(503, {
      message: "A staged attachment disagrees with its source manifest.",
    });
  try {
    if (file.state === "pending") {
      await fileBucket(env).put(file.objectKey, bytes, {
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: workspaceObject(orgId),
      });
    }
    await attachmentBytes(env, file);
  } catch {
    throw new HTTPException(503, {
      message:
        "The staged attachment could not be verified. Its journal is saved; refresh and retry.",
    });
  }
  return { sourceFileId, sha256: file.sha256, size: file.size };
}
