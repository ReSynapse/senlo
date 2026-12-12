/** Narrow top-level plain-text path. PostalMime still parses every original
 * header. Unsupported/ambiguous MIME and non-UTF-8 bodies use its full parser. */
const TEXT_CHUNK_BYTES = 64 * 1024;
const contentNames = new Set([
  "content-type",
  "content-transfer-encoding",
  "content-disposition",
  "content-id",
  "content-description",
]);
function asciiValue(raw: Uint8Array, start: number, end: number) {
  for (let i = start; i < end; i++)
    if (raw[i] !== 9 && (raw[i]! < 32 || raw[i]! > 126)) return false;
  return true;
}
function trimWsp(value: string | undefined) {
  if (value === undefined) return undefined;
  let start = 0,
    end = value.length;
  while (start < end && (value[start] === " " || value[start] === "\t")) start++;
  while (end > start && (value[end - 1] === " " || value[end - 1] === "\t")) end--;
  return value.slice(start, end);
}
function simpleHeaders(raw: Uint8Array, maxHeaderBytes: number) {
  const values = new Map<string, string[]>(),
    decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let start = 0,
    headerBytes = 0,
    field: string | null = null;
  while (start < raw.length) {
    let end = start;
    while (end < raw.length && raw[end] !== 10) {
      if (end - start + headerBytes > maxHeaderBytes) return null;
      end++;
    }
    if (end === raw.length) return null;
    const next = end + 1;
    if (end > start && raw[end - 1] === 13) end--;
    if (end === start) {
      const type = trimWsp(values.get("content-type")?.join("")),
        transfer = trimWsp(values.get("content-transfer-encoding")?.join(""));
      if (
        values.has("content-disposition") ||
        values.has("content-id") ||
        values.has("content-description") ||
        (type !== undefined &&
          !/^text\/plain[ \t]*(?:;[ \t]*charset[ \t]*=[ \t]*(?:"utf-?8"|utf-?8)[ \t]*)?$/i.test(
            type,
          )) ||
        (transfer !== undefined && !/^(?:7bit|8bit)$/i.test(transfer))
      )
        return null;
      return next;
    }
    headerBytes += end - start;
    if (headerBytes > maxHeaderBytes) return null;
    // Do not reinterpret malformed/obs-FWS separators or bare header CRs.
    for (let i = start; i < end; i++) if (raw[i] === 13) return null;
    if (raw[start] === 32 || raw[start] === 9) {
      if (field === null) return null;
      let nonblank = false;
      for (let i = start; i < end; i++) if (raw[i] !== 32 && raw[i] !== 9) nonblank = true;
      if (!nonblank) return null;
      if (values.has(field)) {
        if (!asciiValue(raw, start, end)) return null;
        values.get(field)!.push(decoder.decode(raw.subarray(start, end)));
      }
    } else {
      let colon = start;
      while (colon < end && raw[colon] !== 58) colon++;
      if (colon === end) return null;
      let keyEnd = colon;
      while (keyEnd > start && (raw[keyEnd - 1] === 32 || raw[keyEnd - 1] === 9)) keyEnd--;
      if (keyEnd === start) return null;
      for (let i = start; i < keyEnd; i++)
        if (raw[i]! < 33 || raw[i]! > 126 || raw[i] === 58) return null;
      field = decoder.decode(raw.subarray(start, keyEnd)).toLowerCase();
      if (contentNames.has(field)) {
        if (values.has(field) || !asciiValue(raw, colon + 1, end)) return null;
        values.set(field, [decoder.decode(raw.subarray(colon + 1, end))]);
      }
    }
    start = next;
  }
  return null;
}
function supportsStrictUtf8Stream() {
  // Some native globals accept decoder options without implementing them.
  // Fail closed to the existing parser unless both fatal validation and
  // streaming/BOM/final-flush behavior are supported. Never replace globals.
  try {
    const fatal = new TextDecoder("utf-8", { fatal: true });
    let rejected = false;
    try {
      fatal.decode(Uint8Array.of(0xff));
    } catch (error) {
      rejected = error instanceof TypeError;
    }
    if (!rejected) return false;
    const stream = new TextDecoder("utf-8", { fatal: true });
    if (
      stream.decode(Uint8Array.of(0xef), { stream: true }) !== "" ||
      stream.decode(Uint8Array.of(0xbb, 0xbf, 0x78), { stream: true }) !== "x" ||
      stream.decode(Uint8Array.of(0xef, 0xbb, 0xbf), { stream: true }) !== "\ufeff" ||
      stream.decode(Uint8Array.of(0xf0, 0x9f), { stream: true }) !== "" ||
      stream.decode(Uint8Array.of(0x8c, 0xbf), { stream: true }) !== "🌿" ||
      stream.decode() !== ""
    )
      return false;
    stream.decode(Uint8Array.of(0xe2), { stream: true });
    try {
      stream.decode();
      return false;
    } catch (error) {
      return error instanceof TypeError;
    }
  } catch {
    return false;
  }
}
export async function boundedSourcePlainText(
  raw: Uint8Array,
  options: { headerBytes: number; textCodeUnits: number; current(): void },
) {
  options.current();
  const start = simpleHeaders(raw, options.headerBytes);
  if (start === null || !supportsStrictUtf8Stream()) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "",
    pendingCR = false,
    end = raw.length;
  // PostalMime appends LF to a nonempty unterminated final line and discards
  // its trailing bare CR bytes. Other bare CRs remain content, including CRCRLF.
  const finalLF = end > start && raw[end - 1] !== 10;
  if (finalLF) while (end > start && raw[end - 1] === 13) end--;
  function append(value: string) {
    const remaining = options.textCodeUnits + 1 - text.length;
    if (remaining > 0) text += value.slice(0, remaining);
  }
  function decoded(value: string) {
    value = (pendingCR ? "\r" : "") + value;
    pendingCR = value.endsWith("\r");
    if (pendingCR) value = value.slice(0, -1);
    append(value.replace(/\r\n/g, "\n"));
  }
  try {
    for (let offset = start; offset < end; offset += TEXT_CHUNK_BYTES) {
      options.current();
      decoded(
        decoder.decode(raw.subarray(offset, Math.min(offset + TEXT_CHUNK_BYTES, end)), {
          stream: true,
        }),
      );
      // Keep the complete UTF-8 validation cancellable, including after the
      // display prefix is full. A later invalid byte must force full fallback.
      await Promise.resolve();
    }
    options.current();
    decoded(decoder.decode());
  } catch (error) {
    options.current();
    if (!(error instanceof TypeError)) throw error;
    return null;
  }
  if (pendingCR) append("\r");
  if (finalLF) append("\n");
  return { headers: raw.subarray(0, start), text };
}
