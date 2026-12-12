/** Decode one reviewed MIME message. No API, send, classification or platform
 * port. Bytes are owned for this operation and released by dispose(). */
import PostalMime from "postal-mime";
import { boundedSourcePlainText } from "./mail-source-plain.ts";
import { convert } from "html-to-text";
import { z } from "zod";
import { ApiError } from "./api/client.ts";
import { ArchiveSha256, archiveSha256, ARCHIVE_CHUNK_BYTES } from "./archive-hash.ts";
import { extractMailHeaders } from "./mail-source-headers.ts";
import { inboundFileName, inboundFileType } from "./mail-file-metadata.ts";
import { exportAttachmentSchema, exportMessageSchema } from "./contracts/mail-export.ts";
import { MAX_IMPORT_MESSAGE_BYTES } from "./contracts/mail-transfer.ts";
export const SOURCE_MIME_LIMITS = Object.freeze({
  headerBytes: 2 * 1024 * 1024,
  nestingDepth: 256,
  parts: 10000,
  attachments: 1000,
  textCodeUnits: 100000,
});
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  chunk = z
    .object({ size: z.number().int().positive().max(ARCHIVE_CHUNK_BYTES), sha256: hash })
    .strict(),
  headers = exportMessageSchema.shape.message;
export const sourceMimeMetadata = z
  .object({
    from: z.string(),
    to: z.string(),
    senderName: z.string(),
    subject: z.string(),
    text: z.string().max(SOURCE_MIME_LIMITS.textCodeUnits),
    contentTruncated: z.boolean(),
    messageId: z.string().nullable(),
    cc: headers.shape.cc,
    bcc: headers.shape.bcc,
    headerTo: headers.shape.headerTo,
    replyTo: headers.shape.replyTo,
    rfcMessageId: headers.shape.rfcMessageId,
    inReplyTo: headers.shape.inReplyTo,
    references: headers.shape.references,
    headersKnown: z.boolean(),
    attachments: z
      .array(
        exportAttachmentSchema
          .extend({ chunks: z.array(chunk).max(32) })
          .strict()
          .superRefine((value, context) => {
            if (
              value.chunks.length !== Math.ceil(value.size / ARCHIVE_CHUNK_BYTES) ||
              value.chunks.some(
                (part, index) =>
                  part.size !==
                  Math.min(ARCHIVE_CHUNK_BYTES, value.size - index * ARCHIVE_CHUNK_BYTES),
              )
            )
              context.addIssue({
                code: "custom",
                message: "Decoded source chunk accounting is inconsistent.",
              });
          }),
      )
      .max(SOURCE_MIME_LIMITS.attachments),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      new Set(value.attachments.map((file) => file.id)).size !== value.attachments.length ||
      value.attachments.reduce((size, file) => size + file.size, 0) > MAX_IMPORT_MESSAGE_BYTES
    )
      context.addIssue({
        code: "custom",
        message: "Decoded source file accounting is inconsistent.",
      });
  });
export class SourceMimeError extends Error {
  constructor(
    readonly issue: "unsupported_format" | "too_large",
    message: string,
  ) {
    super(message);
  }
}
function unreadable(): never {
  throw new SourceMimeError(
    "unsupported_format",
    "The source is not a readable MIME message. Keep its original bytes for review.",
  );
}
export async function normalizeSourceMime(
  source: {
    size: number;
    sha256: string;
    chunk(index: number): Promise<Uint8Array>;
  },
  options: { signal?: AbortSignal } = {},
) {
  let disposed = false;
  const files: Uint8Array[] = [];
  function current() {
    if (disposed || options.signal?.aborted)
      throw Object.assign(new Error("Source MIME normalization is closed."), {
        name: "AbortError",
      });
  }
  function dispose() {
    disposed = true;
    files.length = 0;
  }
  current();
  if (
    !Number.isSafeInteger(source.size) ||
    source.size <= 0 ||
    source.size > MAX_IMPORT_MESSAGE_BYTES
  )
    throw new SourceMimeError("too_large", "Source MIME exceeds the supported message bound.");
  hash.parse(source.sha256);
  let raw: Uint8Array | null = new Uint8Array(source.size);
  const whole = new ArchiveSha256();
  try {
    for (let start = 0, index = 0; start < source.size; start += ARCHIVE_CHUNK_BYTES, index++) {
      current();
      const bytes = await source.chunk(index);
      current();
      if (
        !(bytes instanceof Uint8Array) ||
        bytes.length !== Math.min(ARCHIVE_CHUNK_BYTES, source.size - start)
      )
        throw new ApiError(
          409,
          "archive_source_changed",
          "Source MIME chunks changed. Select and review the archive again.",
        );
      whole.update(bytes);
      raw.set(bytes, start);
    }
    if (whole.digest() !== source.sha256)
      throw new ApiError(
        409,
        "archive_source_changed",
        "Source MIME changed. Select and review the archive again.",
      );
    const block = new TextDecoder()
      .decode(raw.subarray(0, SOURCE_MIME_LIMITS.headerBytes))
      .split(/\r?\n\r?\n/, 1)[0]!;
    if (
      !/^(?:from|to|cc|bcc|subject|date|message-id|mime-version|content-type|received|return-path):/im.test(
        block,
      )
    )
      unreadable();
    let parsed;
    try {
      const plain = await boundedSourcePlainText(raw, { ...SOURCE_MIME_LIMITS, current });
      parsed = await new PostalMime({
        maxNestingDepth: SOURCE_MIME_LIMITS.nestingDepth,
        maxHeadersSize: SOURCE_MIME_LIMITS.headerBytes,
        maxPartCount: SOURCE_MIME_LIMITS.parts,
        forceRfc822Attachments: true,
        attachmentEncoding: "arraybuffer",
      }).parse(plain?.headers ?? raw);
      if (plain) parsed.text = plain.text;
    } catch {
      current();
      unreadable();
    }
    current();
    raw = null;
    if (
      !parsed.headers.some((header) =>
        /^(from|to|cc|bcc|subject|date|message-id|mime-version|content-type|received|return-path)$/i.test(
          header.key,
        ),
      )
    )
      unreadable();
    if (parsed.attachments.length > SOURCE_MIME_LIMITS.attachments)
      throw new SourceMimeError(
        "too_large",
        "Source MIME exceeds 1000 attachments. Keep the original for review.",
      );
    const attachments = [];
    let decodedBytes = 0;
    for (const [index, file] of parsed.attachments.entries()) {
      current();
      // arraybuffer was explicitly requested. Never guess a string's encoding.
      if (typeof file.content === "string") unreadable();
      const bytes =
        file.content instanceof Uint8Array ? file.content : new Uint8Array(file.content);
      decodedBytes += bytes.length;
      if (bytes.length > MAX_IMPORT_MESSAGE_BYTES || decodedBytes > MAX_IMPORT_MESSAGE_BYTES)
        throw new SourceMimeError(
          "too_large",
          "Decoded source files exceed the supported message bound.",
        );
      const chunks = [];
      for (let start = 0; start < bytes.length; start += ARCHIVE_CHUNK_BYTES) {
        const part = bytes.subarray(start, Math.min(start + ARCHIVE_CHUNK_BYTES, bytes.length));
        chunks.push({ size: part.length, sha256: archiveSha256(part) });
      }
      attachments.push({
        id: "part-" + String(index + 1).padStart(6, "0"),
        filename: inboundFileName(file.filename, index),
        type: inboundFileType(file.mimeType),
        disposition: file.disposition === "inline" ? "inline" : "attachment",
        contentId: file.contentId?.slice(0, 998) ?? null,
        size: bytes.length,
        sha256: archiveSha256(bytes),
        chunks,
      });
      files.push(bytes);
    }
    let text: string;
    try {
      text =
        parsed.text ||
        (parsed.html
          ? convert(parsed.html, {
              wordwrap: false,
              selectors: [{ selector: "img", format: "skip" }],
              limits: { maxInputLength: Infinity },
            })
          : "");
    } catch {
      current();
      unreadable();
    }
    const metadata = sourceMimeMetadata.parse({
      from: parsed.from?.address ?? "",
      to: (parsed.to ?? [])
        .map((to) =>
          "address" in to ? to.address : to.group.map((item) => item.address).join(", "),
        )
        .join(", "),
      senderName: parsed.from?.name ?? "",
      subject: parsed.subject ?? "(No subject)",
      text: text.slice(0, SOURCE_MIME_LIMITS.textCodeUnits),
      contentTruncated: text.length > SOURCE_MIME_LIMITS.textCodeUnits,
      messageId: parsed.messageId ?? null,
      ...extractMailHeaders(parsed),
      attachments,
    });
    current();
    return {
      get metadata() {
        current();
        return sourceMimeMetadata.parse(metadata);
      },
      fileChunk(index: number, chunkIndex: number) {
        current();
        const file = files[index],
          declared = metadata.attachments[index]?.chunks[chunkIndex];
        if (
          !Number.isSafeInteger(index) ||
          index < 0 ||
          !Number.isSafeInteger(chunkIndex) ||
          chunkIndex < 0 ||
          !file ||
          !declared
        )
          throw new ApiError(
            422,
            "invalid_source_archive",
            "Decoded source file chunk is unavailable.",
          );
        return new Uint8Array(
          file.subarray(
            chunkIndex * ARCHIVE_CHUNK_BYTES,
            chunkIndex * ARCHIVE_CHUNK_BYTES + declared.size,
          ),
        );
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  } finally {
    raw = null;
    whole.destroy();
  }
}
export type SourceMimeMetadata = z.output<typeof sourceMimeMetadata>;
