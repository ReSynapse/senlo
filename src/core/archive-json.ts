/** Canonical JSON for owned archive metadata, never for opaque provider JSON.
 * Sorted keys make duplicate/unknown/noncanonical records rejectable on read. */
export function canonicalArchiveJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${Array.from(value, canonicalArchiveJson).join(",")}]`;
  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype)
    throw new Error("Archive JSON is invalid.");
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalArchiveJson(record[key])}`)
    .join(",")}}`;
}
export function encodeArchiveJson(value: unknown, maximumBytes: number): Uint8Array {
  const bytes = new TextEncoder().encode(canonicalArchiveJson(value));
  if (bytes.byteLength > maximumBytes)
    throw new Error("Archive metadata exceeds its supported bound.");
  return bytes;
}
export function decodeArchiveJson(bytes: Uint8Array, maximumBytes: number): unknown {
  if (bytes.byteLength > maximumBytes)
    throw new Error("Archive metadata exceeds its supported bound.");
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      value: unknown = JSON.parse(text);
    if (canonicalArchiveJson(value) !== text) throw new Error("noncanonical");
    return value;
  } catch {
    throw new Error("Archive metadata is not canonical UTF-8 JSON.");
  }
}
