import { HTTPException } from "hono/http-exception";

/** Enforce actual streamed bytes; Content-Length is only a hint. With an
 * expected size, chunks are copied into one buffer as they arrive instead of
 * being kept until the end (one copy of a 25 MiB message instead of two). */
export async function readBounded(
  stream: ReadableStream<Uint8Array> | null,
  max: number,
  expected?: number,
) {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0,
    buffer =
      expected !== undefined && Number.isSafeInteger(expected) && expected > 0
        ? new Uint8Array(Math.min(expected, max))
        : null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > max) {
        await reader.cancel();
        throw new HTTPException(413, { message: "Upload exceeds the size limit." });
      }
      if (buffer) {
        if (size + value.byteLength > buffer.byteLength) {
          // The hint was short: grow once to what the limit allows.
          const grown = new Uint8Array(
            Math.min(max, Math.max(buffer.byteLength * 2, size + value.byteLength)),
          );
          grown.set(buffer.subarray(0, size));
          buffer = grown;
        }
        buffer.set(value, size);
      } else chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (buffer) return size === buffer.byteLength ? buffer : buffer.slice(0, size);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
