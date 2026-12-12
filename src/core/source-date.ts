/** Source-v2 fresh review rejects implicit local timezone interpretation.
 * Legacy MailTransfer keeps its existing proposedDate policy. */
import { isoDate, proposedDate, type ArchiveFile } from "./mail-archive.ts";
const decoder = new TextDecoder();
function explicitHeaderDate(value: string) {
  // Comments may contain zone-looking text. Remove balanced, possibly nested
  // comments before checking the zone; quoted pairs only escape inside comments.
  // The caller has already bounded the original header input to 256 KiB.
  const parts: string[] = [];
  let depth = 0,
    start = 0;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (depth > 0 && char === "\\") {
      if (++index === value.length) return null;
    } else if (char === "(") {
      if (depth++ === 0) parts.push(value.slice(start, index), " ");
    } else if (char === ")") {
      if (depth === 0) return null;
      if (--depth === 0) start = index + 1;
    }
  }
  if (depth !== 0) return null;
  parts.push(value.slice(start));
  const date = parts.join("").trim();
  // Keep existing explicit RFC/ISO date parsing, including obsolete named US
  // zones. Missing/unknown zones must not acquire the device's local timezone.
  if (
    !/\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?[ \t]*(?:(?:GMT|UTC)?[+-]\d{2}:?\d{2}|UT|UTC|GMT|EST|EDT|CST|CDT|MST|MDT|PST|PDT|Z)$/i.test(
      date,
    )
  )
    return null;
  return isoDate(Date.parse(date));
}
export function proposedSourceDate(raw: Uint8Array, file: ArchiveFile, notes: string[]) {
  const headers = decoder
    .decode(raw.subarray(0, 256 * 1024))
    .split(/\r?\n\r?\n/, 1)[0]!
    .replace(/\r?\n[ \t]+/g, " ");
  const date = headers.match(/^Date:[ \t]*(.*)$/im)?.[1],
    parsed = date ? explicitHeaderDate(date) : null;
  return parsed ?? proposedDate(new Uint8Array(), file, notes);
}
