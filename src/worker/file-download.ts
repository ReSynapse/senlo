import { sha256 } from "@noble/hashes/sha2.js";
import { HTTPException } from "hono/http-exception";
import { withoutBidiControls } from "../core/mail-file-metadata.ts";
import { streamStoredFile } from "./object-encryption.ts";

/** A binary endpoint's streamed body, status and headers (see `handle()`). */
export class StoredBytes {
  constructor(
    readonly body: ReadableStream<Uint8Array> | null,
    readonly status: 200 | 206 | 304 | 416,
    readonly headers: Readonly<Record<string, string>>,
  ) {}
}

/** A stored file as D1 records it: key, plaintext size and SHA-256. */
export interface RecordedFile {
  objectKey: string;
  size: number;
  sha256: string;
}

/** Conditional and range request headers that a download honours. */
export interface DownloadRequest {
  range?: string | null;
  ifRange?: string | null;
  ifNoneMatch?: string | null;
}

/** One `bytes=` range (RFC 9110 §14.1.2). Several ranges or a malformed header
 * are ignored, which serves the whole file. */
export function parseByteRange(
  header: string,
  size: number,
): { offset: number; length: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (suffix === 0) return "unsatisfiable";
    if (size === 0) return null;
    const offset = Math.max(0, size - suffix);
    return { offset, length: size - offset };
  }
  const first = Number(match[1]),
    last = match[2] ? Number(match[2]) : Infinity;
  if (!Number.isSafeInteger(first) || last < first) return null;
  if (first >= size) return "unsatisfiable";
  return { offset: first, length: Math.min(last, size - 1) - first + 1 };
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
type DigestStreamClass = new (algorithm: string) => WritableStream<Uint8Array> & {
  digest: Promise<ArrayBuffer>;
};
/** Incremental SHA-256: the Workers runtime's native DigestStream, or the
 * dependency-free implementation elsewhere (Node tests). */
function runningSha256() {
  const Native = (crypto as unknown as { DigestStream?: DigestStreamClass }).DigestStream;
  if (Native) {
    const stream = new Native("SHA-256"),
      writer = stream.getWriter();
    return {
      update: (bytes: Uint8Array) => writer.write(bytes),
      async digest() {
        await writer.close();
        return hex(new Uint8Array(await stream.digest));
      },
    };
  }
  const hash = sha256.create();
  return {
    update: async (bytes: Uint8Array) => void hash.update(bytes),
    digest: async () => hex(hash.digest()),
  };
}

/** Passes bytes through while hashing them; a stream that is not exactly the
 * recorded file errors at its end, so the client never sees it complete. */
export function verifiedStream(size: number, expected: string) {
  const hash = runningSha256();
  let seen = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > size) throw new Error("Stored file is longer than recorded.");
      await hash.update(chunk);
      controller.enqueue(chunk);
    },
    async flush() {
      if (seen !== size || (await hash.digest()) !== expected)
        throw new Error("Stored file integrity could not be verified.");
    },
  });
}

/**
 * Streams a recorded file without holding it in memory. The whole file is
 * hashed on the way out and checked against D1's digest; a single range is
 * served only from an encrypted file, whose segments authenticate themselves
 * (AES-GCM, ADR 0151). The ETag never changes for one stored file and reveals
 * neither its key nor its digest. Callers have already checked ownership.
 */
export async function storedFileDownload(
  bucket: R2Bucket,
  file: RecordedFile,
  request: DownloadRequest,
  unavailable: string,
): Promise<StoredBytes> {
  const etag = await entityTag(file);
  const base = { ETag: etag, "Accept-Ranges": "bytes" };
  if (
    request.ifNoneMatch
      ?.split(",")
      .map((tag) => tag.trim().replace(/^W\//, ""))
      .some((tag) => tag === etag || tag === "*")
  )
    return new StoredBytes(null, 304, base);
  const range =
    request.range && (!request.ifRange || request.ifRange.trim() === etag)
      ? parseByteRange(request.range, file.size)
      : null;
  if (range === "unsatisfiable")
    return new StoredBytes(null, 416, { ...base, "Content-Range": `bytes */${file.size}` });
  const stored = await streamStoredFile(bucket, file.objectKey, range ?? undefined);
  if (!stored || stored.size !== file.size) {
    await stored?.body.cancel();
    throw new HTTPException(503, { message: unavailable });
  }
  if (stored.range) {
    const { offset, length } = stored.range;
    return new StoredBytes(stored.body, 206, {
      ...base,
      "Content-Range": `bytes ${offset}-${offset + length - 1}/${file.size}`,
      "Content-Length": String(length),
    });
  }
  return new StoredBytes(stored.body.pipeThrough(verifiedStream(file.size, file.sha256)), 200, {
    ...base,
    "Content-Length": String(file.size),
  });
}

/** Opaque validator: storage keys and digests are not public API fields. */
async function entityTag(file: RecordedFile) {
  const tag = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`senlo-etag\0${file.objectKey}\0${file.sha256}`),
  );
  return `"${hex(new Uint8Array(tag)).slice(0, 32)}"`;
}

/** The download headers of a Hono request. */
export function downloadRequest(header: (name: string) => string | undefined): DownloadRequest {
  return {
    range: header("range"),
    ifRange: header("if-range"),
    ifNoneMatch: header("if-none-match"),
  };
}

/** RFC 6266 attachment disposition: an ASCII fallback plus the UTF-8 name, without
 * the bidi controls a name stored before they were removed may still hold. */
export function attachmentDisposition(stored: string) {
  const name = withoutBidiControls(stored) || "file";
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
