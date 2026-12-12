// Application encryption for MAIL_FILES objects (ADR 0151).
//
// Each object is AES-256-GCM in 64 KiB plaintext segments under a key derived
// from its workspace data key, a random per-write salt and the object key. The
// format header lives in R2 custom metadata, so every 5 MiB multipart part maps
// to whole segments and all parts but the last have the same stored size. The
// header is bound as additional data into every segment, with the segment
// index, so a changed header, a moved object or reordered segments fail to open.
// Truncation at a segment boundary is caught by the callers' D1 size checks,
// which this wrapper keeps meaningful by reporting plaintext sizes and ranges.

import { createEnvelope, KeyRingError, type Envelope } from "./key-ring.ts";

export const SEGMENT_BYTES = 64 * 1024;
const TAG_BYTES = 16;
const STORED_SEGMENT = SEGMENT_BYTES + TAG_BYTES;
/** Plaintext bytes in every multipart part except the last (80 segments). */
export const MULTIPART_PART_BYTES = 5 * 1024 * 1024;
const FORMAT = "1";
const META = {
  format: "senlo-enc",
  org: "senlo-org",
  key: "senlo-key",
  salt: "senlo-salt",
} as const;

/** Put options naming the workspace whose key encrypts a stored file. */
export function workspaceObject(organizationId: string) {
  return { [META.org]: organizationId };
}

export class ObjectEncryptionError extends Error {
  constructor(message = "Stored file could not be decrypted.") {
    super(message);
  }
}

/** Workspace data keys, as HKDF base keys. Implemented over D1 and a key ring. */
export interface ObjectKeyPort {
  current(organizationId: string): Promise<{ version: number; key: CryptoKey }>;
  get(organizationId: string, version: number): Promise<CryptoKey>;
}

/**
 * Seals and opens workspace data keys under the `MAIL_OBJECT_KEY` ring. Each
 * wrap binds its workspace and version, so a copied row does not open elsewhere.
 */
export function workspaceKeyWrapping(ring: string) {
  let envelope: Envelope;
  try {
    envelope = createEnvelope(ring, "senlo-object-key-v1", { plaintextBytes: 32 });
  } catch {
    throw new ObjectEncryptionError("Stored file encryption is unavailable.");
  }
  return {
    seal: (raw: Uint8Array, organizationId: string, version: number) =>
      envelope.seal(raw, [organizationId, version]),
    async open(wrapped: string, organizationId: string, version: number) {
      let raw: Uint8Array;
      try {
        raw = await envelope.open(wrapped, [organizationId, version]);
      } catch (error) {
        throw error instanceof KeyRingError ? new ObjectEncryptionError() : error;
      }
      if (raw.length !== 32) throw new ObjectEncryptionError();
      return crypto.subtle.importKey("raw", new Uint8Array(raw), "HKDF", false, ["deriveKey"]);
    },
  };
}

interface Header {
  organizationId: string;
  version: number;
  salt: Uint8Array;
}

const encoder = new TextEncoder();
function base64(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes));
}
function unbase64(value: string) {
  try {
    return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  } catch {
    throw new ObjectEncryptionError();
  }
}

/** Stored size for a plaintext size. An empty object is one authenticated segment. */
export function storedSize(plaintextBytes: number) {
  const segments = Math.max(1, Math.ceil(plaintextBytes / SEGMENT_BYTES));
  return plaintextBytes + segments * TAG_BYTES;
}
/** Plaintext size for a stored size; impossible sizes fail closed. */
export function plaintextSize(stored: number) {
  if (stored === TAG_BYTES) return 0;
  const full = Math.floor(stored / STORED_SEGMENT),
    rest = stored % STORED_SEGMENT;
  if (stored < TAG_BYTES || (rest > 0 && rest <= TAG_BYTES)) throw new ObjectEncryptionError();
  return full * SEGMENT_BYTES + (rest === 0 ? 0 : rest - TAG_BYTES);
}

function headerOf(metadata: Record<string, string> | undefined): Header | null {
  if (!metadata || metadata[META.format] === undefined) return null;
  const organizationId = metadata[META.org],
    version = Number(metadata[META.key]),
    salt = unbase64(metadata[META.salt] ?? "");
  if (
    metadata[META.format] !== FORMAT ||
    !organizationId ||
    organizationId.length > 64 ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    salt.length !== 32
  )
    throw new ObjectEncryptionError();
  return { organizationId, version, salt };
}
function metadataOf(header: Header): Record<string, string> {
  return {
    [META.format]: FORMAT,
    [META.org]: header.organizationId,
    [META.key]: String(header.version),
    [META.salt]: base64(header.salt),
  };
}
/** Application metadata without the format fields. */
function visibleMetadata(metadata: Record<string, string> | undefined) {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(metadata ?? {}))
    if (!Object.values(META).includes(name as never)) result[name] = value;
  return result;
}

async function objectKey(base: CryptoKey, header: Header, key: string) {
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(header.salt),
      info: encoder.encode(`senlo-object-v1\0${key}`),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}
function nonce(index: number) {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setBigUint64(4, BigInt(index));
  return iv;
}
function additionalData(header: Header, key: string, index: number) {
  return encoder.encode(
    JSON.stringify([
      "senlo-object-v1",
      header.organizationId,
      header.version,
      key,
      base64(header.salt),
      index,
    ]),
  );
}

async function sealSegments(
  aes: CryptoKey,
  header: Header,
  key: string,
  plaintext: Uint8Array,
  firstIndex: number,
) {
  const count = Math.max(1, Math.ceil(plaintext.length / SEGMENT_BYTES));
  const out = new Uint8Array(plaintext.length + count * TAG_BYTES);
  for (let i = 0; i < count; i++) {
    const part = plaintext.subarray(i * SEGMENT_BYTES, (i + 1) * SEGMENT_BYTES);
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: nonce(firstIndex + i),
          additionalData: additionalData(header, key, firstIndex + i),
        },
        aes,
        part as Uint8Array<ArrayBuffer>,
      ),
    );
    out.set(sealed, i * STORED_SEGMENT);
  }
  return out;
}
async function openSegments(
  aes: CryptoKey,
  header: Header,
  key: string,
  stored: Uint8Array,
  firstIndex: number,
) {
  const out = new Uint8Array(plaintextSize(stored.length));
  const count = Math.max(1, Math.ceil(stored.length / STORED_SEGMENT));
  for (let i = 0; i < count; i++) {
    try {
      const plain = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: nonce(firstIndex + i),
          additionalData: additionalData(header, key, firstIndex + i),
        },
        aes,
        stored.subarray(i * STORED_SEGMENT, (i + 1) * STORED_SEGMENT) as Uint8Array<ArrayBuffer>,
      );
      out.set(new Uint8Array(plain), i * SEGMENT_BYTES);
    } catch {
      throw new ObjectEncryptionError();
    }
  }
  return out;
}

/** Decrypts a stored byte stream segment by segment, starting at segment
 * `firstIndex`. It emits `length` plaintext bytes after skipping `skip`, and
 * fails on any segment that does not open or a stream of the wrong length. */
function openingStream(
  aes: CryptoKey,
  header: Header,
  key: string,
  firstIndex: number,
  storedLength: number,
  skip: number,
  length: number,
) {
  const buffer = new Uint8Array(STORED_SEGMENT);
  let filled = 0,
    index = firstIndex,
    received = 0,
    skipping = skip,
    remaining = length;
  async function open(
    segment: Uint8Array,
    controller: TransformStreamDefaultController<Uint8Array>,
  ) {
    let plain: Uint8Array;
    try {
      plain = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: nonce(index), additionalData: additionalData(header, key, index) },
          aes,
          segment as Uint8Array<ArrayBuffer>,
        ),
      );
    } catch {
      throw new ObjectEncryptionError();
    }
    index++;
    const start = Math.min(skipping, plain.length);
    skipping -= start;
    const part = plain.subarray(start, start + Math.min(plain.length - start, remaining));
    remaining -= part.length;
    if (part.length) controller.enqueue(part);
  }
  return new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      received += chunk.length;
      if (received > storedLength) throw new ObjectEncryptionError();
      let offset = 0;
      while (offset < chunk.length) {
        // Whole segments inside one chunk open in place, without a copy.
        if (filled === 0 && chunk.length - offset >= STORED_SEGMENT) {
          await open(chunk.subarray(offset, offset + STORED_SEGMENT), controller);
          offset += STORED_SEGMENT;
          continue;
        }
        const take = Math.min(STORED_SEGMENT - filled, chunk.length - offset);
        buffer.set(chunk.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === STORED_SEGMENT) {
          await open(buffer, controller);
          filled = 0;
        }
      }
    },
    async flush(controller) {
      if (received !== storedLength) throw new ObjectEncryptionError();
      if (filled) await open(buffer.subarray(0, filled), controller);
      if (remaining !== 0) throw new ObjectEncryptionError();
    },
  });
}

/** A stored file as a plaintext stream. `authenticated` is true when every
 * byte passed AES-GCM (encrypted files); legacy plaintext files are false. */
export interface StoredStream {
  size: number;
  etag: string;
  authenticated: boolean;
  /** The plaintext range served, or null for the whole file. */
  range: { offset: number; length: number } | null;
  body: ReadableStream<Uint8Array>;
}
const STREAM = Symbol("senlo.storedStream");

/**
 * Streams a stored file in plaintext terms, decrypting 64 KiB segments as they
 * arrive instead of holding the whole file. A range is served only for
 * encrypted files, whose segments authenticate themselves; a legacy plaintext
 * file always streams whole (`range: null`) so callers can check its digest.
 */
export async function streamStoredFile(
  bucket: R2Bucket,
  key: string,
  range?: { offset: number; length: number },
): Promise<StoredStream | null> {
  const encrypted = (bucket as unknown as Record<symbol, unknown>)[STREAM];
  if (typeof encrypted === "function")
    return (encrypted as typeof streamStoredFile)(bucket, key, range);
  const object = await bucket.get(key);
  return object && legacyStream(object);
}
function legacyStream(object: R2ObjectBody): StoredStream {
  return {
    size: object.size,
    etag: object.etag,
    authenticated: false,
    range: null,
    body: object.body,
  };
}

async function plaintextBytes(value: unknown): Promise<Uint8Array> {
  if (value === null) return new Uint8Array();
  if (typeof value === "string") return encoder.encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
  throw new ObjectEncryptionError("Stored files must be written from bytes.");
}
async function sha256Hex(bytes: Uint8Array) {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}
function checksumHex(value: unknown) {
  if (typeof value === "string") return value.toLowerCase();
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    const bytes =
      value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  return undefined;
}

/** A stored object reported in plaintext terms: size and metadata. */
function plainObject<T extends R2Object>(object: T, size: number): T {
  const metadata = visibleMetadata(object.customMetadata);
  return new Proxy(object, {
    get(target, property) {
      if (property === "size") return size;
      if (property === "customMetadata") return metadata;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export interface ObjectEncryptionOptions {
  /** Refuse unencrypted objects and writes without a workspace. */
  strict: boolean;
}

/**
 * A MAIL_FILES binding that encrypts on write and decrypts on read. Writes name
 * their workspace with `customMetadata["senlo-org"]`; without it a non-strict
 * store writes plaintext and a strict store refuses. Reads open any object whose
 * metadata carries the format header; a strict store refuses all others.
 */
export function encryptedObjectStore(
  raw: R2Bucket,
  keys: ObjectKeyPort,
  options: ObjectEncryptionOptions,
): R2Bucket {
  const derived = new Map<string, Promise<CryptoKey>>();
  const aesFor = (header: Header, key: string, base: () => Promise<CryptoKey>) => {
    const id = `${header.organizationId}\0${header.version}\0${base64(header.salt)}\0${key}`;
    let entry = derived.get(id);
    if (!entry) {
      entry = base().then((value) => objectKey(value, header, key));
      if (derived.size > 256) derived.clear();
      derived.set(id, entry);
    }
    return entry;
  };
  const openKey = (header: Header, key: string) =>
    aesFor(header, key, () => keys.get(header.organizationId, header.version));
  async function newHeader(metadata: Record<string, string> | undefined, key: string) {
    const organizationId = metadata?.[META.org];
    if (!organizationId) {
      if (options.strict) throw new ObjectEncryptionError("Stored files need a workspace.");
      return null;
    }
    const current = await keys.current(organizationId);
    const header = {
      organizationId,
      version: current.version,
      salt: crypto.getRandomValues(new Uint8Array(32)),
    };
    return { header, aes: await aesFor(header, key, async () => current.key) };
  }
  const legacy = <T>(value: T) => {
    if (options.strict) throw new ObjectEncryptionError("Stored file is not encrypted.");
    return value;
  };

  async function head(key: string) {
    const object = await raw.head(key);
    if (!object) return null;
    const header = headerOf(object.customMetadata);
    return header ? plainObject(object, plaintextSize(object.size)) : legacy(object);
  }

  async function get(key: string, getOptions?: R2GetOptions) {
    const range = getOptions?.range;
    if (range !== undefined && (range instanceof Headers || "suffix" in range))
      throw new ObjectEncryptionError("Only offset ranges are supported for stored files.");
    if (!range) {
      const object = await raw.get(key, getOptions);
      if (!object || !("arrayBuffer" in object)) return object && legacyOrPlain(object);
      const header = headerOf(object.customMetadata);
      if (!header) return legacy(object);
      const bytes = await openSegments(
        await openKey(header, key),
        header,
        key,
        new Uint8Array(await object.arrayBuffer()),
        0,
      );
      return bodyObject(object, bytes, bytes.length);
    }
    // A ranged read first learns the header and size, then fetches whole segments.
    const meta = await raw.head(key);
    if (!meta) return null;
    const header = headerOf(meta.customMetadata);
    if (!header) return legacy(await raw.get(key, getOptions));
    const size = plaintextSize(meta.size),
      offset = range.offset ?? 0,
      length = range.length ?? size - offset;
    if (offset < 0 || length < 0 || offset + length > size)
      throw new ObjectEncryptionError("Stored file range is outside the file.");
    const segments = Math.max(1, Math.ceil(size / SEGMENT_BYTES)),
      first = Math.min(Math.floor(offset / SEGMENT_BYTES), segments - 1),
      last = Math.max(first, Math.ceil((offset + length) / SEGMENT_BYTES) - 1),
      start = first * STORED_SEGMENT,
      end = Math.min(meta.size, (last + 1) * STORED_SEGMENT);
    const object = await raw.get(key, {
      ...getOptions,
      onlyIf: getOptions?.onlyIf ?? { etagMatches: meta.etag },
      range: { offset: start, length: end - start },
    });
    if (!object) return null;
    // A caller's failed precondition returns metadata only, as R2 does. A change
    // between the header read and this read is an error, never mixed segments.
    if (!("arrayBuffer" in object)) {
      if (getOptions?.onlyIf) return plainObject(object, size);
      throw new ObjectEncryptionError();
    }
    if (object.etag !== meta.etag) throw new ObjectEncryptionError();
    const plain = await openSegments(
      await openKey(header, key),
      header,
      key,
      new Uint8Array(await object.arrayBuffer()),
      first,
    );
    const slice = plain.subarray(
      offset - first * SEGMENT_BYTES,
      offset - first * SEGMENT_BYTES + length,
    );
    return bodyObject(object, slice, size, { offset, length });
  }
  async function stream(
    _bucket: R2Bucket,
    key: string,
    range?: { offset: number; length: number },
  ): Promise<StoredStream | null> {
    if (!range) {
      const object = await raw.get(key);
      if (!object) return null;
      const header = headerOf(object.customMetadata);
      if (!header) return legacy(legacyStream(object));
      const size = plaintextSize(object.size);
      const aes = await openKey(header, key);
      return {
        size,
        etag: object.etag,
        authenticated: true,
        range: null,
        body: object.body.pipeThrough(openingStream(aes, header, key, 0, object.size, 0, size)),
      };
    }
    const meta = await raw.head(key);
    if (!meta) return null;
    const header = headerOf(meta.customMetadata);
    if (!header) {
      legacy(null);
      const object = await raw.get(key);
      return object && legacyStream(object);
    }
    const size = plaintextSize(meta.size),
      { offset, length } = range;
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 1 ||
      offset + length > size
    )
      throw new ObjectEncryptionError("Stored file range is outside the file.");
    const first = Math.floor(offset / SEGMENT_BYTES),
      last = Math.ceil((offset + length) / SEGMENT_BYTES) - 1,
      start = first * STORED_SEGMENT,
      end = Math.min(meta.size, (last + 1) * STORED_SEGMENT);
    const aes = await openKey(header, key);
    const object = await raw.get(key, {
      onlyIf: { etagMatches: meta.etag },
      range: { offset: start, length: end - start },
    });
    if (!object) return null;
    // A change between the header read and this read is an error, never mixed segments.
    if (!("body" in object) || object.etag !== meta.etag) throw new ObjectEncryptionError();
    return {
      size,
      etag: meta.etag,
      authenticated: true,
      range: { offset, length },
      body: object.body.pipeThrough(
        openingStream(aes, header, key, first, end - start, offset - first * SEGMENT_BYTES, length),
      ),
    };
  }
  function legacyOrPlain(object: R2Object) {
    const header = headerOf(object.customMetadata);
    return header ? plainObject(object, plaintextSize(object.size)) : legacy(object);
  }

  async function put(key: string, value: unknown, putOptions?: R2PutOptions) {
    const bytes = await plaintextBytes(value);
    const prepared = await newHeader(putOptions?.customMetadata as Record<string, string>, key);
    if (!prepared) return raw.put(key, bytes, putOptions);
    const expected = checksumHex(putOptions?.sha256);
    if (expected !== undefined && expected !== (await sha256Hex(bytes)))
      throw new ObjectEncryptionError("Stored file checksum does not match.");
    const sealed = await sealSegments(prepared.aes, prepared.header, key, bytes, 0);
    const rest: R2PutOptions = { ...putOptions };
    delete rest.sha256;
    delete rest.md5;
    const object = await raw.put(key, sealed, {
      ...rest,
      sha256: await sha256Hex(sealed),
      customMetadata: {
        ...visibleMetadata(putOptions?.customMetadata as never),
        ...metadataOf(prepared.header),
      },
    });
    return object && plainObject(object, bytes.length);
  }

  async function createMultipartUpload(key: string, uploadOptions?: R2MultipartOptions) {
    const prepared = await newHeader(uploadOptions?.customMetadata as Record<string, string>, key);
    if (!prepared) return raw.createMultipartUpload(key, uploadOptions);
    const upload = await raw.createMultipartUpload(key, {
      ...uploadOptions,
      customMetadata: {
        ...visibleMetadata(uploadOptions?.customMetadata as never),
        ...metadataOf(prepared.header),
      },
    });
    return encryptedUpload(upload, prepared.aes, prepared.header, key);
  }

  return new Proxy(raw, {
    get(target, property) {
      if (property === "head") return head;
      if (property === "get") return get;
      if (property === "put") return put;
      if (property === "createMultipartUpload") return createMultipartUpload;
      if (property === STREAM) return stream;
      // A resumed upload has lost its header, so it may only be aborted.
      if (property === "resumeMultipartUpload")
        return (key: string, uploadId: string) => {
          const upload = raw.resumeMultipartUpload(key, uploadId);
          const refuse = async () => {
            throw new ObjectEncryptionError("Stored file uploads cannot be resumed.");
          };
          return {
            key: upload.key,
            uploadId: upload.uploadId,
            abort: () => upload.abort(),
            uploadPart: refuse,
            complete: refuse,
          } satisfies R2MultipartUpload;
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function bodyObject(
  object: R2ObjectBody,
  bytes: Uint8Array,
  size: number,
  range?: { offset: number; length: number },
): R2ObjectBody {
  const plain = plainObject(object, size);
  // R2 bodies are read once; the first read takes the decrypted bytes as they
  // are instead of copying a file that may be 25 MiB. Later reads copy.
  let taken = false;
  const copy = (): Uint8Array<ArrayBuffer> => {
    if (taken || bytes.byteOffset !== 0 || bytes.byteLength !== bytes.buffer.byteLength)
      return bytes.slice();
    taken = true;
    return bytes as Uint8Array<ArrayBuffer>;
  };
  return new Proxy(plain, {
    get(target, property) {
      if (property === "range") return range ?? { offset: 0, length: size };
      if (property === "arrayBuffer") return async () => copy().buffer;
      if (property === "bytes") return async () => copy();
      if (property === "text") return async () => new TextDecoder().decode(bytes);
      if (property === "json") return async () => JSON.parse(new TextDecoder().decode(bytes));
      if (property === "blob") return async () => new Blob([copy()]);
      if (property === "body")
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(copy());
            controller.close();
          },
        });
      if (property === "bodyUsed") return false;
      return Reflect.get(target, property, target);
    },
  });
}

function encryptedUpload(
  upload: R2MultipartUpload,
  aes: CryptoKey,
  header: Header,
  key: string,
): R2MultipartUpload {
  const segmentsPerPart = MULTIPART_PART_BYTES / SEGMENT_BYTES;
  return new Proxy(upload, {
    get(target, property) {
      if (property === "uploadPart")
        return async (partNumber: number, value: unknown, partOptions?: unknown) => {
          const bytes = await plaintextBytes(value);
          if (
            !Number.isSafeInteger(partNumber) ||
            partNumber < 1 ||
            bytes.length > MULTIPART_PART_BYTES ||
            bytes.length === 0
          )
            throw new ObjectEncryptionError(
              "Stored file parts must be 5 MiB or a final remainder.",
            );
          const sealed = await sealSegments(
            aes,
            header,
            key,
            bytes,
            (partNumber - 1) * segmentsPerPart,
          );
          return target.uploadPart(partNumber, sealed, partOptions as never);
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
