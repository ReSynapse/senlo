import { attachmentFilename, attachmentType } from "./contracts/attachments.ts";

/** MIME labels are untrusted metadata; unsafe names become harmless basenames. */
export function inboundFileName(value: string | null | undefined, index: number) {
  const name = (value ?? "")
    // oxlint-disable-next-line no-control-regex -- reject/sanitize untrusted MIME control characters.
    .replace(/[\x00-\x1f\x7f/\\]/g, "_")
    .trim()
    .slice(0, 255);
  return attachmentFilename.safeParse(name).success ? name : `attachment-${index + 1}`;
}
// Embedding, override, isolate and mark controls can disguise an extension:
// "invoice\u202efdp.exe" displays as "invoiceexe.pdf". Stored mail names stay
// exact; Drive stores names without them.
const bidiControls = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/** `value` without bidirectional reordering controls. */
export function withoutBidiControls(value: string) {
  return value.replace(bidiControls, "");
}
// Senders sometimes name a file "attachment" or "scan"; without an extension
// the saved copy will not open by double-click. Common types only.
const typeExtensions: Record<string, string> = {
  "application/pdf": "pdf",
  "application/zip": "zip",
  "application/json": "json",
  "application/xml": "xml",
  "application/msword": "doc",
  "application/vnd.ms-excel": "xls",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/svg+xml": "svg",
  "text/plain": "txt",
  "text/csv": "csv",
  "text/html": "html",
  "text/calendar": "ics",
  "message/rfc822": "eml",
  "audio/mpeg": "mp3",
  "video/mp4": "mp4",
};
/** `name` plus the extension of `type` when the name has none. Stored names stay exact. */
export function withTypeExtension(name: string, type: string) {
  const extension = typeExtensions[type.toLowerCase()];
  if (!extension || /.\.[\p{L}\p{N}]{1,10}$/u.test(name)) return name;
  const named = `${name}.${extension}`;
  return named.length <= 255 ? named : name;
}
/** A received filename for display and saving, without reordering controls. */
export function displayFileName(value: string, type = "") {
  const name = withoutBidiControls(value).trim();
  return name ? withTypeExtension(name, type) : "attachment.bin";
}
export function inboundFileType(value: string) {
  return attachmentType.safeParse(value).success ? value : "application/octet-stream";
}
