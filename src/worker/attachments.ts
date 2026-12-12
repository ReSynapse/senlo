import { Buffer } from "node:buffer";
import { assertStorageAvailable, quotaCheckedSize, quotaRefusal } from "./storage-quota.ts";
import { workspaceObject } from "./object-encryption.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  attachmentPayloadBytes,
  EMAIL_ATTACHMENT_LIMIT,
  MAX_ATTACHMENT_BYTES,
  MAX_EMAIL_BYTES,
  MAX_SEND_ATTACHMENTS,
} from "../core/contracts/attachments.ts";
import type { AppBindings } from "./env.ts";
import { createDb } from "./db/client.ts";
import { mailAttachment, attachmentSweep } from "./db/schema/index.ts";
import { ownedMail } from "./mail-service.ts";
import { retireKeys, retireUnreferenced } from "./object-purge.ts";
import { storedFileDownload, type DownloadRequest } from "./file-download.ts";

type AttachmentRow = typeof mailAttachment.$inferSelect;
export interface StoredFileInput {
  filename: string;
  type: string;
  bytes: Uint8Array;
  disposition?: "attachment" | "inline";
  contentId?: string | null;
}
export type SendAttachment = { content: ArrayBuffer; filename: string; type: string } & (
  | { disposition: "attachment"; contentId?: never }
  | { disposition: "inline"; contentId: string }
);
export function fileBucket(env: AppBindings) {
  assertLiveService(env);
  if (!env.MAIL_FILES)
    throw new HTTPException(503, { message: "Attachment storage is not configured." });
  return env.MAIL_FILES;
}
// Native base64 (nodejs_compat): the character-by-character codec took ~270 ms
// and a 100 MiB heap peak to decode one 3 MiB upload.
export function encodeFile(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}
export function decodeFile(content: string): Uint8Array {
  const decoded = Buffer.from(content, "base64");
  // Buffer skips characters it cannot decode: re-encoding rejects malformed
  // input as well as noncanonical pad bits.
  if (decoded.toString("base64") !== content)
    throw new HTTPException(422, { message: "Invalid base64 attachment." });
  // Small buffers share Node's pool; never hand out a view of other bytes.
  return decoded.byteLength === decoded.buffer.byteLength
    ? new Uint8Array(decoded.buffer, 0, decoded.byteLength)
    : new Uint8Array(decoded);
}
async function digest(bytes: Uint8Array) {
  const hash = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, "0")).join("");
}

/** Reservation survives object-write failure/crash; only ready rows are visible. */
export async function reserveFile(
  env: AppBindings,
  orgId: string,
  input: StoredFileInput,
): Promise<AttachmentRow> {
  const row = await reserveFileAs(env, orgId, input, crypto.randomUUID());
  if (!row) throw new HTTPException(503, { message: "File storage is busy. Try again later." });
  return row;
}
async function reserveFileAs(
  env: AppBindings,
  orgId: string,
  input: StoredFileInput,
  id: string,
  quota = false,
): Promise<AttachmentRow | null> {
  assertLiveService(env);
  fileBucket(env);
  const row: AttachmentRow = {
    id,
    archiveId: null,
    organizationId: orgId,
    mailId: null,
    objectKey: `attachments/${id}`,
    filename: input.filename,
    type: input.type,
    disposition: input.disposition ?? "attachment",
    contentId: input.contentId ?? null,
    size: input.bytes.byteLength,
    sha256: await digest(input.bytes),
    state: "pending",
    createdAt: Date.now(),
  };
  // A retried upload ID may race its original; only one reservation is created.
  // A quota-checked reservation admits its size in the insert itself, so
  // parallel uploads share one budget (`quotaCheckedSize`).
  const admitted = sql`EXISTS (SELECT 1 FROM mail_attachment WHERE id=${id})`;
  const [created] = await createDb(env.DB)
    .insert(mailAttachment)
    .values(quota ? { ...row, size: quotaCheckedSize(orgId, row.size, admitted) } : row)
    .onConflictDoNothing()
    .returning({ id: mailAttachment.id })
    .catch((error: unknown) => {
      throw quotaRefusal(error, "mail_attachment.size") ?? error;
    });
  if (!created) return null;
  await putFile(env, orgId, row.objectKey, input.bytes);
  return row;
}
/** Stores at most four files, and about 8 MiB of them, at a time. */
const PARALLEL_PUTS = 4;
const PARALLEL_PUT_BYTES = 8 * 1024 * 1024;

/**
 * Reserves every file of one incoming message in a single D1 batch, then
 * stores the bytes with bounded concurrency. It consumes `inputs`: each entry
 * is cleared once its write starts, so stored bytes can be collected while
 * later files are still being written. Reservations survive a failed write
 * for the sweeper, exactly as `reserveFile` does.
 */
export async function reserveFiles(
  env: AppBindings,
  orgId: string,
  inputs: (StoredFileInput | null)[],
): Promise<AttachmentRow[]> {
  assertLiveService(env);
  fileBucket(env);
  const now = Date.now();
  const rows: AttachmentRow[] = [];
  for (const input of inputs) {
    const id = crypto.randomUUID();
    rows.push({
      id,
      archiveId: null,
      organizationId: orgId,
      mailId: null,
      objectKey: `attachments/${id}`,
      filename: input!.filename,
      type: input!.type,
      disposition: input!.disposition ?? "attachment",
      contentId: input!.contentId ?? null,
      size: input!.bytes.byteLength,
      sha256: await digest(input!.bytes),
      state: "pending",
      createdAt: now,
    });
  }
  if (!rows.length) return rows;
  const statements = inboundFileBatches(rows).map((batch) =>
    env.DB.prepare(
      `INSERT INTO mail_attachment
        (id, organization_id, object_key, filename, content_type, disposition, content_id, size, sha256, state, created_at)
      SELECT json_extract(value,'$.id'), ?, json_extract(value,'$.objectKey'), json_extract(value,'$.filename'),
        json_extract(value,'$.type'), json_extract(value,'$.disposition'), json_extract(value,'$.contentId'),
        json_extract(value,'$.size'), json_extract(value,'$.sha256'), 'pending', ?
      FROM json_each(?)`,
    ).bind(orgId, now, JSON.stringify(batch)),
  );
  const created = await env.DB.batch(statements);
  if (created.reduce((count, result) => count + (result.meta.changes ?? 0), 0) !== rows.length)
    throw new HTTPException(503, { message: "File storage is busy. Try again later." });
  let next = 0,
    active = 0,
    activeBytes = 0,
    failed = false;
  await new Promise<void>((resolve, reject) => {
    const launch = () => {
      if (failed) return;
      if (next === inputs.length && active === 0) return resolve();
      while (
        next < inputs.length &&
        active < PARALLEL_PUTS &&
        (active === 0 || activeBytes + inputs[next]!.bytes.byteLength <= PARALLEL_PUT_BYTES)
      ) {
        const index = next++,
          bytes = inputs[index]!.bytes;
        inputs[index] = null;
        active++;
        activeBytes += bytes.byteLength;
        putFile(env, orgId, rows[index]!.objectKey, bytes).then(
          () => {
            active--;
            activeBytes -= bytes.byteLength;
            launch();
          },
          (error: unknown) => {
            failed = true;
            reject(error);
          },
        );
      }
    };
    launch();
  });
  return rows;
}
/** Keep D1 parameters bounded without one SQL statement per MIME part. */
export function inboundFileBatches<T>(files: readonly T[]) {
  const batches: T[][] = [];
  for (let i = 0; i < files.length; i += 128) batches.push(files.slice(i, i + 128));
  return batches;
}
function putFile(env: AppBindings, orgId: string, key: string, bytes: Uint8Array) {
  return fileBucket(env).put(key, bytes, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: workspaceObject(orgId),
  });
}
/** Stable per workspace, draft and client upload ID; formatted as an RFC 9562 v8 UUID. */
async function uploadAttachmentId(orgId: string, mailId: string, uploadId: string) {
  const hash = await digest(
    new TextEncoder().encode(`draft-upload\0${orgId}\0${mailId}\0${uploadId}`),
  );
  const hex = `${hash.slice(0, 12)}8${hash.slice(13, 16)}${((parseInt(hash[16]!, 16) & 3) | 8).toString(16)}${hash.slice(17, 32)}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function attachmentRows(env: AppBindings, orgId: string, mailId: string) {
  assertLiveService(env);
  await ownedMail(createDb(env.DB), orgId, mailId);
  return createDb(env.DB)
    .select()
    .from(mailAttachment)
    .where(
      and(
        eq(mailAttachment.organizationId, orgId),
        eq(mailAttachment.mailId, mailId),
        eq(mailAttachment.state, "ready"),
      ),
    )
    .orderBy(mailAttachment.createdAt, mailAttachment.id);
}
export async function attachmentBytes(env: AppBindings, row: AttachmentRow) {
  assertLiveService(env);
  const object = await fileBucket(env).get(row.objectKey);
  if (!object || object.size !== row.size)
    throw new HTTPException(503, { message: "This attachment is unavailable. Try again later." });
  const bytes = new Uint8Array(await object.arrayBuffer());
  if ((await digest(bytes)) !== row.sha256)
    throw new HTTPException(503, { message: "This attachment is unavailable. Try again later." });
  return bytes;
}
export async function readOwnedAttachment(
  env: AppBindings,
  orgId: string,
  mailId: string,
  id: string,
  maxBytes?: number,
) {
  assertLiveService(env);
  const row = (await attachmentRows(env, orgId, mailId)).find((item) => item.id === id);
  if (!row) throw new HTTPException(404, { message: "Attachment not found." });
  // Refuse from stored metadata before reading private bytes.
  if (maxBytes !== undefined && row.size > maxBytes)
    throw new HTTPException(413, {
      message: "This file is too large for an agent read. Download it from the message.",
    });
  return { attachment: row, content: encodeFile(await attachmentBytes(env, row)) };
}
/** Streams an owned ready attachment (Range, ETag), verified as it is sent. */
export async function downloadOwnedAttachment(
  env: AppBindings,
  orgId: string,
  mailId: string,
  id: string,
  request: DownloadRequest,
) {
  assertLiveService(env);
  const row = (await attachmentRows(env, orgId, mailId)).find((item) => item.id === id);
  if (!row) throw new HTTPException(404, { message: "Attachment not found." });
  return {
    attachment: row,
    file: await storedFileDownload(
      fileBucket(env),
      row,
      request,
      "This attachment is unavailable. Try again later.",
    ),
  };
}
export async function attachDraftFile(
  env: AppBindings,
  orgId: string,
  mailId: string,
  input: StoredFileInput,
  uploadId?: string,
) {
  assertLiveService(env);
  const db = createDb(env.DB);
  const draft = await ownedMail(db, orgId, mailId);
  const id = uploadId ? await uploadAttachmentId(orgId, mailId, uploadId) : crypto.randomUUID();
  const sha256 = await digest(input.bytes);
  const replay = async () => {
    const [row] = await db
      .select()
      .from(mailAttachment)
      .where(and(eq(mailAttachment.id, id), eq(mailAttachment.organizationId, orgId)));
    if (!row) return null;
    if (
      row.sha256 !== sha256 ||
      row.size !== input.bytes.byteLength ||
      row.filename !== input.filename ||
      row.type !== input.type
    )
      throw new HTTPException(409, {
        message: "This upload was already used for a different file. Attach the file again.",
      });
    if (row.state === "deleted")
      throw new HTTPException(409, {
        message: "This file was removed from the draft. Attach it again to add it.",
      });
    return row;
  };
  // A confirmed replay returns the committed file even if the draft has since been sent.
  let row = uploadId ? await replay() : null;
  if (row?.state === "ready" && row.mailId === mailId) return row;
  if (draft.folder !== "drafts" || draft.deliveryState !== "idle")
    throw new HTTPException(409, { message: "Only idle drafts can accept attachments." });
  if (input.bytes.byteLength > MAX_ATTACHMENT_BYTES)
    throw new HTTPException(413, { message: EMAIL_ATTACHMENT_LIMIT });
  if (!row) await assertStorageAvailable(env, orgId, input.bytes.byteLength);
  const reserved = row ? null : await reserveFileAs(env, orgId, input, id, true);
  row = reserved ?? row ?? (await replay());
  if (!row) throw new HTTPException(503, { message: "File storage is busy. Retry the upload." });
  if (row.state === "ready" && row.mailId === mailId) return row;
  // A replayed or racing reservation stores the same verified bytes before publishing.
  if (!reserved) await putFile(env, orgId, row.objectKey, input.bytes);
  // D1 batch is a transaction: publish and revision increment cannot interleave
  // with the send claim. Concurrent uploads share the same count/byte boundary.
  const [published] = await env.DB.batch([
    env.DB.prepare(`UPDATE mail_attachment SET mail_id = ?, state = 'ready'
      WHERE id = ? AND organization_id = ? AND state = 'pending'
      AND EXISTS (SELECT 1 FROM mail WHERE id = ? AND organization_id = ? AND folder = 'drafts' AND delivery_state = 'idle')
      AND (SELECT count(*) FROM mail_attachment WHERE mail_id = ? AND state = 'ready') < ?
      AND (SELECT coalesce(sum(4 * ((size + 2) / 3)), 0) FROM mail_attachment WHERE mail_id = ? AND state = 'ready')
        + 4 * ((size + 2) / 3) <= ? RETURNING id`).bind(
      mailId,
      row.id,
      orgId,
      mailId,
      orgId,
      mailId,
      MAX_SEND_ATTACHMENTS,
      mailId,
      MAX_EMAIL_BYTES,
    ),
    // changes() refers to the immediately preceding pending→ready UPDATE in
    // this batch, including when securityD1 wraps the entire transaction.
    env.DB.prepare(`UPDATE mail SET attachment_revision = attachment_revision + 1, send_revision = send_revision + 1 WHERE id = ? AND organization_id = ?
      AND changes() = 1 AND folder = 'drafts' AND delivery_state = 'idle'
      AND EXISTS (SELECT 1 FROM mail_attachment WHERE id = ? AND mail_id = ? AND state = 'ready')`).bind(
      mailId,
      orgId,
      row.id,
      mailId,
    ),
  ]);
  if (!published?.results.length) {
    // A concurrent replay of the same upload ID may have published it first.
    const settled = uploadId ? await replay() : null;
    if (settled?.state === "ready" && settled.mailId === mailId) return settled;
    // Do not immediately delete R2 after an uncertain DB write. The reservation
    // is safe for the sweeper; a committed file must never be lost on retry.
    throw new HTTPException(409, {
      message: "Draft changed or attachment limits were reached. Refresh before retrying.",
    });
  }
  return { ...row, mailId, state: "ready" as const };
}
/**
 * Forward: copies ready files of another owned message onto an idle draft as
 * plain attachments. Each copy has a stable identity per draft, source and
 * file, so a retry returns the copies already made. Count and size limits are
 * checked from stored metadata before any bytes are read.
 */
export async function copyDraftFiles(
  env: AppBindings,
  orgId: string,
  mailId: string,
  fromMailId: string,
  attachmentIds: readonly string[],
) {
  assertLiveService(env);
  if (fromMailId === mailId)
    throw new HTTPException(422, { message: "Choose files from another message." });
  const draft = await ownedMail(createDb(env.DB), orgId, mailId);
  const sources = await attachmentRows(env, orgId, fromMailId);
  const copies = await Promise.all(
    [...new Set(attachmentIds)].map(async (attachmentId) => {
      const row = sources.find((item) => item.id === attachmentId);
      if (!row) throw new HTTPException(404, { message: "Attachment not found." });
      const uploadId = `forward\0${fromMailId}\0${attachmentId}`;
      return { row, uploadId, id: await uploadAttachmentId(orgId, mailId, uploadId) };
    }),
  );
  if (draft.folder !== "drafts" || draft.deliveryState !== "idle")
    throw new HTTPException(409, { message: "Only idle drafts can accept attachments." });
  const present = await attachmentRows(env, orgId, mailId);
  const copied = new Map(present.map((row) => [row.id, row]));
  const added = copies.filter((copy) => !copied.has(copy.id));
  const bytes = [...present, ...added.map((copy) => copy.row)].reduce(
    (total, row) => total + attachmentPayloadBytes(row.size),
    0,
  );
  if (present.length + added.length > MAX_SEND_ATTACHMENTS || bytes > MAX_EMAIL_BYTES)
    throw new HTTPException(413, { message: EMAIL_ATTACHMENT_LIMIT });
  const attachments: AttachmentRow[] = [];
  // One file in memory at a time.
  for (const copy of copies)
    attachments.push(
      copied.get(copy.id) ??
        (await attachDraftFile(
          env,
          orgId,
          mailId,
          {
            filename: copy.row.filename,
            type: copy.row.type,
            bytes: await attachmentBytes(env, copy.row),
          },
          copy.uploadId,
        )),
    );
  return attachments;
}
export async function detachDraftFile(env: AppBindings, orgId: string, mailId: string, id: string) {
  assertLiveService(env);
  const row = (await attachmentRows(env, orgId, mailId)).find((item) => item.id === id);
  if (!row) throw new HTTPException(404, { message: "Attachment not found." });
  const [removed] = await env.DB.batch([
    env.DB.prepare(`UPDATE mail_attachment SET state = 'deleted' WHERE id = ? AND organization_id = ? AND mail_id = ? AND state = 'ready'
      AND EXISTS (SELECT 1 FROM mail WHERE id = ? AND organization_id = ? AND folder = 'drafts' AND delivery_state = 'idle') RETURNING id`).bind(
      id,
      orgId,
      mailId,
      mailId,
      orgId,
    ),
    env.DB.prepare(`UPDATE mail SET attachment_revision = attachment_revision + 1, send_revision = send_revision + 1 WHERE id = ? AND organization_id = ? AND folder = 'drafts' AND delivery_state = 'idle'
      AND EXISTS (SELECT 1 FROM mail_attachment WHERE id = ? AND state = 'deleted')`).bind(
      mailId,
      orgId,
      id,
    ),
  ]);
  if (!removed?.results.length)
    throw new HTTPException(409, { message: "Only idle drafts can remove attachments." });
  return { removed: true as const };
}

/** Read all bytes before claiming delivery; unavailable storage leaves an idle draft. */
export async function prepareSendAttachments(
  env: AppBindings,
  orgId: string,
  mailId: string,
): Promise<(SendAttachment & { sha256: string })[]> {
  assertLiveService(env);
  const rows = await attachmentRows(env, orgId, mailId);
  if (
    rows.length > MAX_SEND_ATTACHMENTS ||
    rows.reduce((total, row) => total + attachmentPayloadBytes(row.size), 0) > MAX_EMAIL_BYTES
  )
    throw new HTTPException(413, {
      message: EMAIL_ATTACHMENT_LIMIT,
    });
  const files: (SendAttachment & { sha256: string })[] = [];
  for (const row of rows)
    files.push({
      filename: row.filename,
      type: row.type,
      ...(row.disposition === "inline" && row.contentId
        ? { disposition: "inline" as const, contentId: row.contentId }
        : { disposition: "attachment" as const }),
      sha256: row.sha256,
      content: (await attachmentBytes(env, row)).buffer,
    });
  return files;
}

export { inboundFileName, inboundFileType } from "../core/mail-file-metadata.ts";

/** Bounded nightly cleanup, with a persisted R2 cursor to avoid scan starvation.
 * Stored bytes are retired for the delayed purge, never deleted here. */
export async function sweepAttachments(env: AppBindings, now = Date.now()) {
  assertLiveService(env);
  if (!env.MAIL_FILES) return;
  const db = createDb(env.DB),
    cutoff = now - 24 * 60 * 60 * 1000;
  const stale = await db
    .select()
    .from(mailAttachment)
    .where(
      or(
        eq(mailAttachment.state, "deleted"),
        and(
          eq(mailAttachment.state, "pending"),
          lt(mailAttachment.createdAt, cutoff),
          sql`${mailAttachment.objectKey} NOT LIKE 'mail-import-v2/%'`,
        ),
        and(eq(mailAttachment.state, "ready"), isNull(mailAttachment.mailId)),
      ),
    )
    .limit(100);
  for (const row of stale)
    // The row and its key's retirement commit together (ADR 0157). A sealed
    // generation also belongs to the import journal: only the row goes here, and
    // sweepPrivateObjects retires the bytes once nothing references them.
    await env.DB.batch([
      ...(row.objectKey.startsWith("mail-import-v2/")
        ? []
        : [retireKeys(env.DB, [row.objectKey], now)]),
      env.DB.prepare("DELETE FROM mail_attachment WHERE id=?").bind(row.id),
    ]);
  const [position] = await db.select().from(attachmentSweep).where(eq(attachmentSweep.id, "files"));
  const page = await env.MAIL_FILES.list({
    prefix: "attachments/",
    limit: 100,
    ...(position?.cursor ? { cursor: position.cursor } : {}),
  });
  await retireUnreferenced(
    env.DB,
    page.objects.filter((item) => item.uploaded.getTime() < cutoff).map((item) => item.key),
    now,
  );
  const cursor = page.truncated ? page.cursor : null;
  await db
    .insert(attachmentSweep)
    .values({ id: "files", cursor })
    .onConflictDoUpdate({ target: attachmentSweep.id, set: { cursor } });
}
