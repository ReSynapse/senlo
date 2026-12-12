/** Private archive MIME reconstruction with range reads. Retains no complete
 * MIME/file buffer and performs no sending. Original MIME uses a separate port. */
import { archiveSha256 } from "./archive-hash.ts";
import { PORTABLE_V2_LIMITS, type ArchiveV2Descriptor } from "./contracts/mail-archive-v2.ts";
import { mailRfcMessageId, parseRfcMessageIds } from "./mail-recipients.ts";
type Message = ArchiveV2Descriptor["message"];
type File = ArchiveV2Descriptor["attachments"][number];
const encoder = new TextEncoder(),
  alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64(bytes: Uint8Array) {
  let result = "";
  for (let offset = 0; offset < bytes.length; offset += 3) {
    const a = bytes[offset]!,
      b = bytes[offset + 1],
      c = bytes[offset + 2],
      value = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    result +=
      alphabet[(value >>> 18) & 63]! +
      alphabet[(value >>> 12) & 63]! +
      (b === undefined ? "=" : alphabet[(value >>> 6) & 63]!) +
      (c === undefined ? "=" : alphabet[value & 63]!);
  }
  return result;
}
function header(value: string) {
  // oxlint-disable-next-line no-control-regex -- imported metadata cannot inject MIME headers.
  return value.replace(/[\x00-\x1f\x7f]/g, " ").trim();
}
function encodedHeader(value: string) {
  const result = [];
  let chunk = "";
  for (const char of value) {
    if (encoder.encode(chunk + char).length > 42) {
      result.push(`=?UTF-8?B?${base64(encoder.encode(chunk))}?=`);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk) result.push(`=?UTF-8?B?${base64(encoder.encode(chunk))}?=`);
  return result.join("\r\n ");
}
function thread(name: string, values: readonly string[]) {
  const lines = [];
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
const encodedLength = (size: number) => 4 * Math.ceil(size / 3) + 2 * Math.ceil(size / 57);
interface Segment {
  size: number;
  read(start: number, end: number): Promise<Uint8Array>;
}
function literal(value: string): Segment {
  const bytes = encoder.encode(value);
  return {
    size: bytes.length,
    async read(start, end) {
      return bytes.subarray(start, end);
    },
  };
}
function binary(size: number, load: (start: number, end: number) => Promise<Uint8Array>): Segment {
  return {
    size: encodedLength(size),
    async read(start, end) {
      if (start === end) return new Uint8Array();
      const line = Math.floor(start / 78),
        first = line * 57,
        last = Math.min(size, (Math.floor((end - 1) / 78) + 1) * 57),
        bytes = await load(first, last);
      if (!(bytes instanceof Uint8Array) || bytes.length !== last - first)
        throw new Error("MIME source returned an incomplete range.");
      let encoded = "";
      for (let offset = 0; offset < bytes.length; offset += 57)
        encoded += base64(bytes.subarray(offset, offset + 57)) + "\r\n";
      const result = encoder.encode(encoded).slice(start - line * 78, end - line * 78);
      if (result.length !== end - start) throw new Error("MIME range could not be reconstructed.");
      return result;
    },
  };
}
export function createReconstructedMail(options: {
  message: Message;
  attachments: readonly File[];
  readAttachment(id: string, start: number, end: number): Promise<Uint8Array>;
  signal?: AbortSignal;
}) {
  const message = options.message;
  if (message.contentTruncated)
    throw new Error("Restore the missing original before exporting a truncated message.");
  if (options.attachments.length > PORTABLE_V2_LIMITS.attachments)
    throw new Error("Too many files for a portable message.");
  const boundary = `senlo_v2_${archiveSha256(encoder.encode(message.id))}`,
    rfcId = mailRfcMessageId(message),
    body = encoder.encode(message.text),
    segments: Segment[] = [
      literal(
        [
          `From: ${message.senderName ? `${encodedHeader(header(message.senderName))} ` : ""}<${header(message.from)}>`,
          `To: ${header(message.source === "inbound" && message.headersKnown ? message.headerTo.join(", ") : message.to)}`,
          ...(message.cc ? [`Cc: ${header(message.cc)}`] : []),
          ...(message.bcc ? [`Bcc: ${header(message.bcc)}`] : []),
          ...(message.replyTo.length
            ? [`Reply-To: ${message.replyTo.map(header).join(", ")}`]
            : []),
          `Subject: ${encodedHeader(header(message.subject))}`,
          `Date: ${new Date(message.receivedAt).toUTCString()}`,
          ...(rfcId ? [`Message-ID: ${rfcId}`] : []),
          ...(message.inReplyTo.length ? [thread("In-Reply-To", message.inReplyTo)] : []),
          ...(message.references.length ? [thread("References", message.references)] : []),
          "MIME-Version: 1.0",
          "X-Senlo-Export: reconstructed; original-headers-unavailable",
          `Content-Type: multipart/mixed; boundary="${boundary}"`,
          "",
          `--${boundary}`,
          "Content-Type: text/plain; charset=utf-8",
          "Content-Transfer-Encoding: base64",
          "",
          "",
        ].join("\r\n"),
      ),
      binary(body.length, async (start, end) => body.subarray(start, end)),
    ];
  for (const file of options.attachments) {
    if (
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.size > PORTABLE_V2_LIMITS.objectBytes
    )
      throw new Error("File size exceeds the archive bound.");
    const filename = encodeURIComponent(file.filename).replace(
      /['()*]/g,
      (value) => `%${value.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    segments.push(
      literal(
        [
          `--${boundary}`,
          `Content-Type: ${header(file.type)}`,
          `Content-Disposition: ${file.disposition}; filename*=UTF-8''${filename}`,
          ...(file.contentId
            ? [`Content-ID: <${header(file.contentId).replace(/^<|>$/g, "")}>`]
            : []),
          "Content-Transfer-Encoding: base64",
          "",
          "",
        ].join("\r\n"),
      ),
      binary(file.size, (start, end) => options.readAttachment(file.id, start, end)),
    );
  }
  segments.push(literal(`--${boundary}--\r\n`));
  const size = segments.reduce((sum, segment) => sum + segment.size, 0);
  if (size > PORTABLE_V2_LIMITS.objectBytes)
    throw new Error(
      "Reconstructed MIME exceeds the portable message bound. No complete archive was produced.",
    );
  function current() {
    if (options.signal?.aborted)
      throw Object.assign(new Error("Archive export cancelled."), { name: "AbortError" });
  }
  return {
    size,
    async read(start: number, end: number) {
      current();
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < start ||
        end > size ||
        end - start > PORTABLE_V2_LIMITS.chunkBytes
      )
        throw new Error("Invalid MIME range.");
      const result = new Uint8Array(end - start);
      let position = 0;
      for (const segment of segments) {
        if (position >= end) break;
        const left = Math.max(start, position),
          right = Math.min(end, position + segment.size);
        if (right > left) {
          const bytes = await segment.read(left - position, right - position);
          current();
          result.set(bytes, left - start);
        }
        position += segment.size;
      }
      return result;
    },
  };
}
