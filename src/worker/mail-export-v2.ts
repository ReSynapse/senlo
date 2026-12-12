/** Verified live v2 export ports. One message/file page at a time; no MIME
 * reconstruction or provider requests execute inside a Worker request. */
import { and, asc, count, eq, gt } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { ArchiveSha256, archiveSha256 } from "../core/archive-hash.ts";
import { encodeArchiveMetadata, utf16Bytes } from "../core/archive-metadata.ts";
import {
  archiveV2Id,
  archiveV2WireEvidence,
  archiveV2AttachmentMetadata,
  PORTABLE_V2_LIMITS,
} from "../core/contracts/mail-archive-v2.ts";
import {
  exportMessageSchema,
  preservedOriginalSchema,
  exportAttachmentSchema,
} from "../core/contracts/mail-export.ts";
import * as contracts from "../core/contracts/mail-export-v2.ts";
import { fileBucket } from "./attachments.ts";
import { createDb, type Database } from "./db/client.ts";
import { mail, mailbox, category, mailAttachment, mailOriginal } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { archiveEvidenceBytes, retainedArchiveSnapshot } from "./mail-archive-evidence.ts";
import { decodeV2Evidence } from "../core/portable-v2-metadata.ts";
import { ownedMail } from "./mail-service.ts";
import { assertLiveService } from "./recovery-mode.ts";
type Original = typeof mailOriginal.$inferSelect;
type Box = typeof mailbox.$inferSelect;
const changed = () =>
  new HTTPException(409, { message: "Mailbox content changed. Start a fresh export." });
const unavailable = () =>
  new HTTPException(503, {
    message: "Export source bytes are unavailable. Restore their exact contents before exporting.",
  });
const unsupported = () =>
  new HTTPException(422, {
    message:
      "This saved message exceeds portable v2 metadata bounds. No complete archive was produced.",
  });
function bounded<T>(action: () => T): T {
  try {
    return action();
  } catch {
    throw unsupported();
  }
}
async function ownedBox(db: Database, organizationId: string, id: string) {
  const [box] = await db
    .select()
    .from(mailbox)
    .where(and(eq(mailbox.organizationId, organizationId), eq(mailbox.id, id)))
    .limit(1);
  if (!box) throw new HTTPException(404, { message: "Mailbox not found." });
  return box;
}
function digestValue(value: unknown, limit = PORTABLE_V2_LIMITS.evidenceBytes) {
  return archiveSha256(bounded(() => encodeArchiveMetadata(value, limit)));
}
async function state(env: AppBindings, organizationId: string, id: string, knownBox?: Box) {
  assertLiveService(env);
  const db = createDb(env.DB),
    message = await ownedMail(db, organizationId, id),
    box = knownBox ?? (await ownedBox(db, organizationId, message.mailboxId));
  if (box.id !== message.mailboxId || box.organizationId !== organizationId) throw changed();
  const files = await db
    .select()
    .from(mailAttachment)
    .where(
      and(
        eq(mailAttachment.organizationId, organizationId),
        eq(mailAttachment.mailId, id),
        eq(mailAttachment.state, "ready"),
      ),
    )
    .orderBy(asc(mailAttachment.id))
    .limit(PORTABLE_V2_LIMITS.attachments + 1);
  if (files.length > PORTABLE_V2_LIMITS.attachments) throw unsupported();
  const [original] = await db
    .select()
    .from(mailOriginal)
    .where(
      and(
        eq(mailOriginal.organizationId, organizationId),
        eq(mailOriginal.mailboxId, box.id),
        eq(mailOriginal.mailId, id),
        eq(mailOriginal.state, "ready"),
      ),
    )
    .limit(1);
  if (message.hasOriginal && !original) throw unavailable();
  const [classification] = message.categoryId
    ? await db
        .select()
        .from(category)
        .where(
          and(eq(category.organizationId, organizationId), eq(category.id, message.categoryId)),
        )
        .limit(1)
    : [];
  if (message.categoryId && !classification) throw unavailable();
  let liveReply: {
    replyToId: string | null;
    historicalReply: { mailboxId: string; id: string } | null;
  } = { replyToId: null, historicalReply: null };
  if (message.replyToId !== null) {
    const [parent] = await db
      .select({ id: mail.id, mailboxId: mail.mailboxId })
      .from(mail)
      .where(and(eq(mail.organizationId, organizationId), eq(mail.id, message.replyToId)))
      .limit(1);
    if (parent?.mailboxId === box.id) {
      const [parentOriginal] = await db
        .select({ copyKey: mailOriginal.copyKey })
        .from(mailOriginal)
        .where(
          and(
            eq(mailOriginal.organizationId, organizationId),
            eq(mailOriginal.mailboxId, box.id),
            eq(mailOriginal.mailId, parent.id),
            eq(mailOriginal.state, "ready"),
          ),
        )
        .limit(1);
      liveReply = { replyToId: parentOriginal?.copyKey || parent.id, historicalReply: null };
    } else
      liveReply = {
        replyToId: null,
        historicalReply: { mailboxId: parent?.mailboxId ?? box.id, id: message.replyToId },
      };
  }
  const hash = new ArchiveSha256();
  try {
    // Fixed-width component digests avoid aggregate JSON/metadata allocation.
    // Private storage keys bind the live review but never leave this function.
    for (const value of [box, message, classification ?? null, original ?? null, liveReply])
      hash.update(new TextEncoder().encode(digestValue(value)));
    for (const file of files)
      hash.update(
        new TextEncoder().encode(digestValue(file, PORTABLE_V2_LIMITS.attachmentMetadataBytes)),
      );
    return {
      db,
      box,
      message,
      files,
      original,
      liveReply,
      classification: classification ?? null,
      id: bounded(() => archiveV2Id.parse(original?.copyKey || message.id)),
      fingerprint: hash.digest(),
    };
  } finally {
    hash.destroy();
  }
}
type State = Awaited<ReturnType<typeof state>>;
async function expected(env: AppBindings, org: string, id: string, fingerprint: string) {
  const value = await state(env, org, id);
  if (value.fingerprint !== fingerprint) throw changed();
  return value;
}
function legacyEvidence(original: Original) {
  const source = bounded(() => preservedOriginalSchema.parse(original));
  if (source.metadata.length * 2 > PORTABLE_V2_LIMITS.sourceMetadataBytes) throw unsupported();
  const hash = new ArchiveSha256();
  try {
    for (let start = 0; start < source.metadata.length * 2; start += PORTABLE_V2_LIMITS.chunkBytes)
      hash.update(
        utf16Bytes(
          source.metadata,
          start,
          Math.min(source.metadata.length * 2, start + PORTABLE_V2_LIMITS.chunkBytes),
        ),
      );
    const { metadata: _, ...rest } = source;
    return bounded(() =>
      encodeArchiveMetadata(
        archiveV2WireEvidence.parse({
          ...rest,
          metadata: { size: source.metadata.length * 2, sha256: hash.digest() },
        }),
        PORTABLE_V2_LIMITS.evidenceBytes,
      ),
    );
  } finally {
    hash.destroy();
  }
}
function evidenceReference(original: Original | undefined) {
  if (!original || original.mimeKind !== "original") return null;
  if (original.evidenceEncoding === null) {
    if (
      original.evidenceObjectKey ||
      original.sourceMetadataObjectKey ||
      original.snapshotObjectKey
    )
      throw unavailable();
    const bytes = legacyEvidence(original);
    return { size: bytes.length, sha256: archiveSha256(bytes) };
  }
  if (
    original.evidenceEncoding !== "typed-tree-v1" ||
    !original.evidenceObjectKey ||
    original.evidenceSize === null ||
    original.evidenceSize < 0 ||
    original.evidenceSize > PORTABLE_V2_LIMITS.evidenceBytes ||
    !original.evidenceSha256 ||
    !/^[a-f0-9]{64}$/.test(original.evidenceSha256)
  )
    throw unavailable();
  return { size: original.evidenceSize, sha256: original.evidenceSha256 };
}
async function reply(value: State, env: AppBindings) {
  const id = value.message.replyToId;
  if (id !== null) {
    return value.liveReply;
  }
  if (value.original?.evidenceEncoding === "typed-tree-v1") {
    const saved = await retainedArchiveSnapshot(env, value.original);
    return {
      replyToId: null,
      historicalReply:
        saved.historicalReply ??
        (saved.message.replyToId
          ? { mailboxId: saved.message.mailboxId, id: saved.message.replyToId }
          : null),
    };
  }
  return { replyToId: null, historicalReply: null };
}
async function verifyCanonicalEvidence(env: AppBindings, original: Original | undefined) {
  if (
    !original ||
    original.mimeKind !== "original" ||
    original.evidenceEncoding !== "typed-tree-v1"
  )
    return;
  try {
    const header = decodeV2Evidence(
      await archiveEvidenceBytes(
        env,
        original.evidenceObjectKey,
        original.evidenceSize,
        original.evidenceSha256,
        PORTABLE_V2_LIMITS.evidenceBytes,
      ),
    );
    if (
      header.sha256 !== original.sha256 ||
      header.size !== original.size ||
      !original.sourceMetadataObjectKey ||
      header.metadata.size !== original.sourceMetadataSize ||
      header.metadata.sha256 !== original.sourceMetadataSha256
    )
      throw unavailable();
  } catch {
    throw unavailable();
  }
}
export async function listExportV2(env: AppBindings, org: string, id: string, cursor?: string) {
  assertLiveService(env);
  const db = createDb(env.DB),
    box = await ownedBox(db, org, id);
  if (cursor && (await ownedMail(db, org, cursor)).mailboxId !== id)
    throw new HTTPException(404, { message: "Export position not found." });
  const rows = await db
    .select({ id: mail.id })
    .from(mail)
    .where(
      and(
        eq(mail.organizationId, org),
        eq(mail.mailboxId, id),
        cursor ? gt(mail.id, cursor) : undefined,
      ),
    )
    .orderBy(asc(mail.id))
    .limit(contracts.EXPORT_V2_PAGE_SIZE + 1);
  const [total] = !cursor
    ? await db
        .select({ value: count() })
        .from(mail)
        .where(and(eq(mail.organizationId, org), eq(mail.mailboxId, id)))
    : [];
  const entries = [];
  for (const row of rows.slice(0, contracts.EXPORT_V2_PAGE_SIZE)) {
    const value = await state(env, org, row.id, box);
    entries.push({ id: value.id, readId: row.id, fingerprint: value.fingerprint });
  }
  return {
    mailbox: { id: box.id, address: box.address, name: box.name },
    totalCount: total?.value ?? null,
    entries,
    nextCursor: rows.length > contracts.EXPORT_V2_PAGE_SIZE ? entries.at(-1)!.readId : null,
  };
}
export async function describeV2(env: AppBindings, org: string, id: string, fingerprint: string) {
  const value = await expected(env, org, id, fingerprint),
    linked = await reply(value, env),
    sourceEvidence = evidenceReference(value.original);
  await verifyCanonicalEvidence(env, value.original);
  const snapshot = bounded(() =>
    contracts.exportV2Snapshot.parse({
      fingerprint,
      message: {
        ...exportMessageSchema.shape.message.parse(value.message),
        id: value.id,
        replyToId: linked.replyToId,
      },
      category: exportMessageSchema.shape.category.parse(value.classification),
      historicalReply: linked.historicalReply,
      attachments: value.files.length,
      eml: value.original
        ? {
            kind: value.original.mimeKind,
            size: value.original.size,
            sha256: value.original.sha256,
          }
        : null,
      sourceEvidence,
    }),
  );
  const bytes = bounded(() => encodeArchiveMetadata(snapshot, PORTABLE_V2_LIMITS.descriptorBytes));
  await expected(env, org, id, fingerprint);
  return new Uint8Array(bytes);
}
export async function filesV2(
  env: AppBindings,
  org: string,
  id: string,
  fingerprint: string,
  cursor?: string,
) {
  const value = await expected(env, org, id, fingerprint),
    position = cursor ? value.files.findIndex((file) => file.id === cursor) : -1;
  if (cursor && position < 0) throw new HTTPException(404, { message: "File position not found." });
  const selected = value.files.slice(position + 1, position + 1 + contracts.EXPORT_V2_PAGE_SIZE);
  return bounded(
    () =>
      new Uint8Array(
        encodeArchiveMetadata(
          contracts.exportV2FilesPage.parse({
            files: selected.map((file) => ({
              ...archiveV2AttachmentMetadata.parse({
                ...exportAttachmentSchema.parse(file),
                id: file.archiveId || file.id,
              }),
              readId: file.id,
            })),
            nextCursor:
              position + 1 + selected.length < value.files.length ? selected.at(-1)!.id : null,
          }),
          contracts.EXPORT_V2_FILE_PAGE_BYTES,
        ),
      ),
  );
}
function bounds(start: number, end: number, size: number) {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end > size ||
    end - start > PORTABLE_V2_LIMITS.chunkBytes
  )
    throw new HTTPException(422, { message: "Requested range exceeds the source or chunk bound." });
}
async function objectRange(
  env: AppBindings,
  key: string,
  size: number,
  start: number,
  end: number,
) {
  if (!Number.isSafeInteger(size) || size < 0 || size > PORTABLE_V2_LIMITS.objectBytes || !key)
    throw unavailable();
  bounds(start, end, size);
  const bucket = fileBucket(env),
    head = await bucket.head(key);
  if (!head || head.size !== size) throw unavailable();
  if (start === end) return new Uint8Array();
  const object = await bucket.get(key, {
    range: { offset: start, length: end - start },
    onlyIf: { etagMatches: head.etag },
  });
  if (
    !object ||
    typeof (object as R2ObjectBody).arrayBuffer !== "function" ||
    object.version !== head.version
  )
    throw unavailable();
  const bytes = new Uint8Array(await (object as R2ObjectBody).arrayBuffer()),
    final = await bucket.head(key);
  if (
    bytes.length !== end - start ||
    !final ||
    final.version !== head.version ||
    final.etag !== head.etag ||
    final.size !== size
  )
    throw unavailable();
  return bytes;
}
export async function contentV2(
  env: AppBindings,
  org: string,
  id: string,
  fingerprint: string,
  role: "mime" | "evidence" | "source-metadata",
  start: number,
  end: number,
) {
  const value = await expected(env, org, id, fingerprint),
    original = value.original;
  if (!original)
    throw new HTTPException(404, {
      message: "Retained content not found. Reconstruct MIME from the current snapshot.",
    });
  let bytes: Uint8Array;
  if (role === "mime")
    bytes = await objectRange(env, original.objectKey, original.size, start, end);
  else {
    const reference = evidenceReference(original);
    if (!reference)
      throw new HTTPException(404, { message: "Original source evidence not found." });
    if (original.evidenceEncoding === null) {
      const size = role === "evidence" ? reference.size : original.metadata.length * 2;
      bounds(start, end, size);
      bytes =
        role === "evidence"
          ? legacyEvidence(original).slice(start, end)
          : utf16Bytes(original.metadata, start, end);
    } else if (role === "evidence") {
      bounds(start, end, reference.size);
      // The client verifies the complete declared hash. No 8MiB packet is
      // collected merely to answer a <=1MiB range request.
      bytes = await objectRange(env, original.evidenceObjectKey!, reference.size, start, end);
    } else {
      const size = original.sourceMetadataSize;
      if (
        !original.sourceMetadataObjectKey ||
        size === null ||
        size < 0 ||
        size > PORTABLE_V2_LIMITS.sourceMetadataBytes ||
        size % 2 !== 0 ||
        !original.sourceMetadataSha256
      )
        throw unavailable();
      bytes = await objectRange(env, original.sourceMetadataObjectKey, size, start, end);
    }
  }
  await expected(env, org, id, fingerprint);
  return new Uint8Array(bytes);
}
export async function fileV2(
  env: AppBindings,
  org: string,
  id: string,
  attachmentId: string,
  fingerprint: string,
  start: number,
  end: number,
) {
  const value = await expected(env, org, id, fingerprint),
    file = value.files.find((item) => item.id === attachmentId);
  if (!file) throw new HTTPException(404, { message: "File not found." });
  const bytes = await objectRange(env, file.objectKey, file.size, start, end);
  await expected(env, org, id, fingerprint);
  return bytes;
}
