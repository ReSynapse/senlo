/** Per-operation private, disk-backed archive index. Values are opaque bytes;
 * keys are identifiers, never filesystem paths. No mailbox-sized enumeration.
 * Platforms must copy on write/read and settle writes only after commit. */
export const ARCHIVE_STORE_LIMITS = Object.freeze({
  keyBytes: 256,
  valueBytes: 1024 * 1024,
  pageBytes: 1024 * 1024,
  pageRecords: 64,
});
export type ArchiveStoreFailure = "invalid" | "closed" | "quota" | "io";
export class ArchiveStoreError extends Error {
  constructor(readonly code: ArchiveStoreFailure) {
    super(
      `Archive index ${code === "quota" ? "has insufficient storage" : code === "closed" ? "is closed" : code === "invalid" ? "request is invalid" : "could not be accessed"}.`,
    );
    this.name = "ArchiveStoreError";
  }
}
export interface ArchiveStoreRecord {
  key: string;
  bytes: Uint8Array;
}
export interface ArchiveStorePage {
  records: ArchiveStoreRecord[];
  nextCursor: string | null;
}
export interface ArchiveStoreQuery {
  prefix?: string;
  after?: string;
  limit?: number;
}
export interface ArchiveStore {
  /** Exclusive, atomic insert; false means already present, never overwritten. */
  insert(key: string, bytes: Uint8Array): Promise<boolean>;
  get(key: string): Promise<Uint8Array | null>;
  page(query?: ArchiveStoreQuery): Promise<ArchiveStorePage>;
  count(prefix?: string): Promise<number>;
  delete(key: string): Promise<void>;
  /** Immediately fences new requests; settles/aborts owned requests and removes
   * only this operation's storage. Idempotent, including after cancellation. */
  dispose(): Promise<void>;
}
export type ArchiveStoreFactory = (signal?: AbortSignal) => Promise<ArchiveStore>;
const keyCharacters = /^[a-z0-9][a-z0-9./:_-]*$/;
export function archiveStoreKey(key: string): string {
  if (
    typeof key !== "string" ||
    key.length > ARCHIVE_STORE_LIMITS.keyBytes ||
    !keyCharacters.test(key)
  )
    throw new ArchiveStoreError("invalid");
  return key;
}
export function archiveStoreValue(bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > ARCHIVE_STORE_LIMITS.valueBytes)
    throw new ArchiveStoreError("invalid");
  return bytes;
}
export function archiveStorePrefix(prefix = ""): string {
  if (prefix !== "") archiveStoreKey(prefix);
  return prefix;
}
export function archiveStoreQuery(query: ArchiveStoreQuery = {}) {
  const prefix = archiveStorePrefix(query.prefix),
    after = query.after === undefined ? "" : archiveStoreKey(query.after),
    limit = query.limit ?? ARCHIVE_STORE_LIMITS.pageRecords;
  if (
    (after && !after.startsWith(prefix)) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > ARCHIVE_STORE_LIMITS.pageRecords
  )
    throw new ArchiveStoreError("invalid");
  // All permitted keys are ASCII below DEL. SQLite BINARY and IndexedDB string
  // order therefore agree, including prefix/exclusive-cursor boundaries.
  return { prefix, after, limit, upper: prefix + "\x7f" };
}
