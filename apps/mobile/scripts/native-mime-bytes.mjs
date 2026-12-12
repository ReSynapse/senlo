/** Native-only replacement for PostalMime's three binary Blob roundtrips.
 * Matches the shared 32 MiB message ceiling; original MIME decoding/boundary
 * logic stays upstream. This allocates one decoded-part-sized output copy. */
export const NATIVE_MIME_PART_LIMIT = 32 * 1024 * 1024;
function bytes(part) {
  if (part instanceof ArrayBuffer) return new Uint8Array(part);
  if (ArrayBuffer.isView(part))
    return new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
  throw new TypeError("Native MIME assembly requires byte-buffer parts.");
}
export async function assembleNativeMimeBytes(parts) {
  if (!Array.isArray(parts)) throw new TypeError("Native MIME parts must be an array.");
  let length = 0;
  for (const part of parts) {
    const size = bytes(part).byteLength;
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      !Number.isSafeInteger(length + size) ||
      length + size > NATIVE_MIME_PART_LIMIT
    )
      throw new RangeError("A native MIME part exceeds the 32 MiB limit.");
    length += size;
  }
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    const view = bytes(part);
    if (view.byteLength > length - offset)
      throw new RangeError("Native MIME parts changed during assembly.");
    output.set(view, offset);
    offset += view.byteLength;
  }
  if (offset !== length) throw new RangeError("Native MIME parts changed during assembly.");
  return output.buffer;
}
