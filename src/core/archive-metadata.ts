/** Deterministic bounded metadata tree. Strings use explicit UTF-16LE code
 * units, preserving even legacy lone surrogates without JSON escape inflation.
 * Provider metadata remains an opaque string, never a parsed provider object. */
const DEPTH = 16,
  NODES = 300_000,
  KEYS = 64,
  CONTAINERS = 4096;
function invalid(): never {
  throw new Error("Archive metadata encoding is invalid or exceeds its bound.");
}
export function utf16Bytes(value: string, start = 0, end = value.length * 2) {
  if (
    typeof value !== "string" ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end > value.length * 2
  )
    invalid();
  const bytes = new Uint8Array(end - start);
  for (let i = start; i < end; i++) {
    const code = value.charCodeAt(Math.floor(i / 2));
    bytes[i - start] = i % 2 ? code >>> 8 : code & 255;
  }
  return bytes;
}
export function utf16String(bytes: Uint8Array) {
  if (bytes.length % 2) invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    parts: string[] = [];
  for (let start = 0; start < bytes.length; start += 16_384) {
    const units = new Uint16Array(Math.min(8192, (bytes.length - start) / 2));
    for (let i = 0; i < units.length; i++) units[i] = view.getUint16(start + i * 2, true);
    parts.push(String.fromCharCode(...units));
  }
  return parts.join("");
}
function entries(value: object) {
  if (Object.getPrototypeOf(value) !== Object.prototype) invalid();
  const keys = Object.keys(value);
  if (keys.length > KEYS) invalid();
  return keys
    .filter((key) => {
      const property = Object.getOwnPropertyDescriptor(value, key)!;
      if (key.length > KEYS || property.get || property.set) invalid();
      return property.value !== undefined;
    })
    .sort();
}
export function encodeArchiveMetadata(value: unknown, maximum: number): Uint8Array {
  let nodes = 0,
    containers = 0,
    size = 0;
  function count(value: unknown, depth: number) {
    if (++nodes > NODES || depth > DEPTH) invalid();
    if (value === null || typeof value === "boolean") size++;
    else if (typeof value === "number") {
      if (!Number.isFinite(value)) invalid();
      size += 9;
    } else if (typeof value === "string") size += 5 + value.length * 2;
    else if (Array.isArray(value)) {
      if (++containers > CONTAINERS) invalid();
      size += 5;
      for (const item of value) count(item, depth + 1);
    } else if (typeof value === "object") {
      if (++containers > CONTAINERS) invalid();
      const keys = entries(value);
      size += 5;
      for (const key of keys) {
        count(key, depth + 1);
        count((value as Record<string, unknown>)[key], depth + 1);
      }
    } else invalid();
    if (!Number.isSafeInteger(size) || size > maximum) invalid();
  }
  if (!Number.isSafeInteger(maximum) || maximum < 1) invalid();
  count(value, 0);
  const bytes = new Uint8Array(size),
    view = new DataView(bytes.buffer);
  let offset = 0;
  function length(value: number) {
    view.setUint32(offset, value, true);
    offset += 4;
  }
  function write(value: unknown) {
    if (value === null) bytes[offset++] = 0;
    else if (value === false) bytes[offset++] = 1;
    else if (value === true) bytes[offset++] = 2;
    else if (typeof value === "number") {
      bytes[offset++] = 3;
      view.setFloat64(offset, value, true);
      offset += 8;
    } else if (typeof value === "string") {
      bytes[offset++] = 4;
      length(value.length);
      for (let i = 0; i < value.length; i++) {
        view.setUint16(offset, value.charCodeAt(i), true);
        offset += 2;
      }
    } else if (Array.isArray(value)) {
      bytes[offset++] = 5;
      length(value.length);
      for (const item of value) write(item);
    } else {
      const keys = entries(value as object);
      bytes[offset++] = 6;
      length(keys.length);
      for (const key of keys) {
        write(key);
        write((value as Record<string, unknown>)[key]);
      }
    }
  }
  write(value);
  if (offset !== size) invalid();
  return bytes;
}
export function decodeArchiveMetadata(
  bytes: Uint8Array,
  maximum: number,
  check?: (path: readonly (string | number)[], value: unknown) => void,
): unknown {
  if (
    !(bytes instanceof Uint8Array) ||
    !Number.isSafeInteger(maximum) ||
    maximum < 1 ||
    bytes.length > maximum
  )
    invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0,
    nodes = 0,
    containers = 0;
  function need(count: number) {
    if (!Number.isSafeInteger(count) || count < 0 || offset + count > bytes.length) invalid();
  }
  function length() {
    need(4);
    const n = view.getUint32(offset, true);
    offset += 4;
    return n;
  }
  function read(depth: number, path: (string | number)[], keyValue = false): unknown {
    if (++nodes > NODES || depth > DEPTH) invalid();
    need(1);
    const tag = bytes[offset++];
    let value: unknown;
    if (tag === 0) value = null;
    else if (tag === 1 || tag === 2) value = tag === 2;
    else if (tag === 3) {
      need(8);
      value = view.getFloat64(offset, true);
      offset += 8;
      if (!Number.isFinite(value as number)) invalid();
    } else if (tag === 4) {
      const n = length();
      if (keyValue && n > KEYS) invalid();
      need(n * 2);
      value = utf16String(bytes.subarray(offset, offset + n * 2));
      offset += n * 2;
    } else if (tag === 5) {
      if (++containers > CONTAINERS) invalid();
      const n = length();
      if (n > NODES - nodes || n > bytes.length - offset) invalid();
      const array: unknown[] = [];
      for (let i = 0; i < n; i++) array.push(read(depth + 1, [...path, i]));
      value = array;
    } else if (tag === 6) {
      if (++containers > CONTAINERS) invalid();
      const n = length();
      if (n > KEYS || n * 2 > NODES - nodes || n * 6 > bytes.length - offset) invalid();
      const object: Record<string, unknown> = {};
      let previous: string | undefined;
      for (let i = 0; i < n; i++) {
        const key = read(depth + 1, path, true);
        if (typeof key !== "string" || (previous !== undefined && key <= previous)) invalid();
        previous = key;
        Object.defineProperty(object, key, {
          value: read(depth + 1, [...path, key]),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      value = object;
    } else invalid();
    if (!keyValue) check?.(path, value);
    return value;
  }
  const value = read(0, []);
  if (offset !== bytes.length) invalid();
  return value;
}
