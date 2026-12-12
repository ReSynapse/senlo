import { assertLiveService } from "./recovery-mode.ts";
import { and, asc, count, eq, gt } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import * as contracts from "../core/contracts/mail-export.ts";
import { mailRfcMessageId, parseRfcMessageIds } from "../core/mail-recipients.ts";
import { attachmentBytes, encodeFile, fileBucket } from "./attachments.ts";
import { createDb, type Database } from "./db/client.ts";
import { category, mail, mailbox, mailAttachment, mailOriginal } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { ownedMail } from "./mail-service.ts";
import { contentDigest, originalBytes } from "./mail-transfer.ts";
import { retainedSourceEvidence } from "./mail-archive-evidence.ts";

const changed = () =>
  new HTTPException(409, {
    message:
      "Mailbox content changed during export. Start a fresh export before saving the archive.",
  });
async function ownedMailbox(db: Database, orgId: string, id: string) {
  const [box] = await db
    .select()
    .from(mailbox)
    .where(and(eq(mailbox.organizationId, orgId), eq(mailbox.id, id)))
    .limit(1);
  if (!box) throw new HTTPException(404, { message: "Mailbox not found." });
  return box;
}
async function readExportState(env: AppBindings, orgId: string, id: string) {
  assertLiveService(env);
  const db = createDb(env.DB),
    message = await ownedMail(db, orgId, id);
  const box = await ownedMailbox(db, orgId, message.mailboxId);
  const files = await db
    .select()
    .from(mailAttachment)
    .where(
      and(
        eq(mailAttachment.organizationId, orgId),
        eq(mailAttachment.mailId, id),
        eq(mailAttachment.state, "ready"),
      ),
    )
    .orderBy(asc(mailAttachment.createdAt), asc(mailAttachment.id));
  const [original] = await db
    .select()
    .from(mailOriginal)
    .where(
      and(
        eq(mailOriginal.organizationId, orgId),
        eq(mailOriginal.mailId, id),
        eq(mailOriginal.mailboxId, box.id),
        eq(mailOriginal.state, "ready"),
      ),
    )
    .limit(1);
  if (message.hasOriginal && !original)
    throw new HTTPException(503, {
      message: "A preserved original is missing. Restore its record before exporting this mailbox.",
    });
  const [classification] = message.categoryId
    ? await db
        .select()
        .from(category)
        .where(and(eq(category.organizationId, orgId), eq(category.id, message.categoryId)))
        .limit(1)
    : [];
  if (message.categoryId && !classification)
    throw new HTTPException(503, {
      message: "A message category is unavailable. Repair it before exporting this mailbox.",
    });
  const state = {
    message: { ...message, organizationId: undefined },
    category: classification ? { ...classification, organizationId: undefined } : null,
    preservedOriginal:
      original && original.mimeKind === "original"
        ? await retainedSourceEvidence(env, original)
        : null,
    attachments: files.map((file) => contracts.exportAttachmentSchema.parse(file)),
  };
  // Include the mailbox identity so an address/name change invalidates an export.
  const fingerprint = await contentDigest(
    new TextEncoder().encode(
      JSON.stringify({
        mailbox: { id: box.id, address: box.address, name: box.name },
        ...state,
        // Reconstructed retained bytes are not provider-original evidence, but
        // changing their integrity record must still invalidate this export.
        retainedMime: original
          ? { sha256: original.sha256, size: original.size, kind: original.mimeKind }
          : null,
      }),
    ),
  );
  return { ...state, fingerprint, files, original };
}
type ExportState = Awaited<ReturnType<typeof readExportState>>;
async function expectedState(env: AppBindings, orgId: string, id: string, fingerprint: string) {
  const state = await readExportState(env, orgId, id);
  if (state.fingerprint !== fingerprint) throw changed();
  return state;
}

export async function listExport(env: AppBindings, orgId: string, id: string, cursor?: string) {
  assertLiveService(env);
  const db = createDb(env.DB),
    box = await ownedMailbox(db, orgId, id);
  if (cursor) {
    const position = await ownedMail(db, orgId, cursor);
    if (position.mailboxId !== id)
      throw new HTTPException(404, { message: "Export position not found." });
  }
  const rows = await db
    .select({ id: mail.id })
    .from(mail)
    .where(
      and(
        eq(mail.organizationId, orgId),
        eq(mail.mailboxId, id),
        cursor ? gt(mail.id, cursor) : undefined,
      ),
    )
    .orderBy(asc(mail.id))
    .limit(contracts.EXPORT_PAGE_SIZE + 1);
  const [total] = await db
    .select({ value: count() })
    .from(mail)
    .where(and(eq(mail.organizationId, orgId), eq(mail.mailboxId, id)));
  const entries = [];
  for (const row of rows.slice(0, contracts.EXPORT_PAGE_SIZE)) {
    const state = await readExportState(env, orgId, row.id);
    if (state.message.mailboxId !== id) throw changed();
    entries.push({ id: row.id, fingerprint: state.fingerprint });
  }
  return {
    format: contracts.MAILBOX_EXPORT_FORMAT,
    mailbox: box,
    totalCount: total!.value,
    entries,
    nextCursor: rows.length > contracts.EXPORT_PAGE_SIZE ? entries.at(-1)!.id : null,
  };
}
function header(value: string) {
  // MIME headers cannot introduce new fields, even for historical/imported input.
  // oxlint-disable-next-line no-control-regex -- remove untrusted header controls.
  return value.replace(/[\x00-\x1f\x7f]/g, " ").trim();
}
function encodedHeader(value: string) {
  // Split by Unicode code point before UTF-8 encoding to avoid broken characters.
  const chunks: string[] = [];
  let pending = "";
  for (const char of value) {
    if (new TextEncoder().encode(pending + char).length > 42) {
      chunks.push(pending);
      pending = "";
    }
    pending += char;
  }
  if (pending) chunks.push(pending);
  return chunks
    .map((part) => `=?UTF-8?B?${encodeFile(new TextEncoder().encode(part))}?=`)
    .join("\r\n ");
}
function base64Lines(bytes: Uint8Array) {
  return (
    encodeFile(bytes)
      .match(/.{1,76}/g)
      ?.join("\r\n") ?? ""
  );
}
function threadHeader(name: string, values: readonly string[]) {
  const lines: string[] = [];
  let line = `${name}:`;
  for (const id of parseRfcMessageIds(values)) {
    if (line.length + 1 + id.length > 78) {
      lines.push(line);
      line = ` ${id}`;
    } else line += ` ${id}`;
  }
  lines.push(line);
  return lines.join("\r\n");
}
async function recordedOriginal(
  env: AppBindings,
  original: { objectKey: string; size: number; sha256: string },
) {
  const stored = await fileBucket(env).head(original.objectKey);
  if (!stored || stored.size !== original.size)
    throw new HTTPException(503, {
      message: "Original message storage is unavailable. Restore it before continuing.",
    });
  return { sha256: original.sha256, size: original.size };
}
async function emlBytes(env: AppBindings, state: ExportState) {
  if (state.original) return originalBytes(env, state.original);
  if (state.message.contentTruncated)
    throw new HTTPException(503, {
      message:
        "This message has a truncated reading view and no original. Restore its source before exporting.",
    });
  const message = state.message;
  const rfcMessageId = mailRfcMessageId(message);
  const boundary = `senlo_export_${state.fingerprint}`;
  const parts = [
    `From: ${message.senderName ? `${encodedHeader(header(message.senderName))} ` : ""}<${header(message.from)}>`,
    `To: ${header(message.source === "inbound" && message.headersKnown ? message.headerTo.join(", ") : message.to)}`,
    ...(message.cc ? [`Cc: ${header(message.cc)}`] : []),
    // This is a private archive, never the transmitted MIME. Bcc remains
    // available for moving a user's own sent mail/drafts to another client.
    ...(message.bcc ? [`Bcc: ${header(message.bcc)}`] : []),
    ...(message.replyTo.length ? [`Reply-To: ${message.replyTo.map(header).join(", ")}`] : []),
    `Subject: ${encodedHeader(header(message.subject))}`,
    `Date: ${new Date(message.receivedAt).toUTCString()}`,
    ...(rfcMessageId ? [`Message-ID: ${rfcMessageId}`] : []),
    ...(message.inReplyTo.length ? [threadHeader("In-Reply-To", message.inReplyTo)] : []),
    ...(message.references.length ? [threadHeader("References", message.references)] : []),
    "MIME-Version: 1.0",
    "X-Senlo-Export: reconstructed; original-headers-unavailable",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(new TextEncoder().encode(message.text)),
  ];
  for (const file of state.files) {
    const bytes = await attachmentBytes(env, file);
    const filename = encodeURIComponent(file.filename).replace(
      /['()*]/g,
      (value) => `%${value.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    parts.push(
      `--${boundary}`,
      `Content-Type: ${header(file.type)}`,
      `Content-Disposition: ${file.disposition}; filename*=UTF-8''${filename}`,
      ...(file.contentId ? [`Content-ID: <${header(file.contentId).replace(/^<|>$/g, "")}>`] : []),
      "Content-Transfer-Encoding: base64",
      "",
      base64Lines(bytes),
    );
  }
  parts.push(`--${boundary}--`, "");
  return new TextEncoder().encode(parts.join("\r\n"));
}
export async function describeExport(
  env: AppBindings,
  orgId: string,
  id: string,
  fingerprint: string,
) {
  assertLiveService(env);
  const state = await expectedState(env, orgId, id, fingerprint);
  // A preserved original is described from its D1 record and a size check of
  // the stored file; its bytes are verified when the content is downloaded,
  // and clients check them against this digest. Only a reconstruction is built.
  const eml = state.original
    ? await recordedOriginal(env, state.original)
    : await emlBytes(env, state).then(async (bytes) => ({
        sha256: await contentDigest(bytes),
        size: bytes.length,
      }));
  // The archive writer downloads and verifies every independent attachment;
  // avoid reading up to 1000 objects inside this single Worker request.
  await expectedState(env, orgId, id, fingerprint);
  return {
    fingerprint,
    message: state.message,
    category: state.category,
    preservedOriginal: state.preservedOriginal,
    eml: {
      kind:
        state.original && state.original.mimeKind === "original"
          ? ("original" as const)
          : ("reconstructed" as const),
      sha256: eml.sha256,
      size: eml.size,
    },
    attachments: state.attachments,
  };
}
export async function exportMessageBytes(
  env: AppBindings,
  orgId: string,
  id: string,
  fingerprint: string,
) {
  assertLiveService(env);
  const state = await expectedState(env, orgId, id, fingerprint);
  const bytes = await emlBytes(env, state);
  await expectedState(env, orgId, id, fingerprint);
  return bytes;
}
export async function exportAttachmentBytes(
  env: AppBindings,
  orgId: string,
  id: string,
  attachmentId: string,
  fingerprint: string,
) {
  assertLiveService(env);
  const state = await expectedState(env, orgId, id, fingerprint);
  const file = state.files.find((row) => row.id === attachmentId);
  if (!file) throw new HTTPException(404, { message: "Attachment not found." });
  const bytes = await attachmentBytes(env, file);
  await expectedState(env, orgId, id, fingerprint);
  return bytes;
}
