/** Native-only provider handles. Never persist tokens/paths in recovery or logs. */
export const NATIVE_DIRECTORY_LIMITS = Object.freeze({
  protocolVersion: 1,
  handles: 4,
  pageEntries: 32,
  pageBytes: 1024 * 1024,
  entryBytes: 512 * 1024,
  tokenBytes: 256 * 1024,
  pathCodeUnits: 65_536,
  depth: Math.floor((65_536 + 1) / 2),
  files: 4_000_000,
  directories: 4_000_000,
  logicalBytes: 8 * 1024 ** 4,
  readBytes: 1024 * 1024,
} as const);
export type NativeDirectoryHandle = string;
export type NativeDirectoryToken = string;
export type NativeDirectoryCursor = string;
export type NativeDirectoryEntry = {
  kind: "file" | "directory";
  path: string;
  token: NativeDirectoryToken;
  size: number | null;
  lastModified: number | null;
};
export type NativeDirectoryPage = { entries: NativeDirectoryEntry[]; done: boolean };
export type NativeDirectoryErrorCode =
  | "ERR_SOURCE_DIRECTORY_CANCELLED"
  | "ERR_SOURCE_DIRECTORY_INVALID"
  | "ERR_SOURCE_DIRECTORY_BUSY"
  | "ERR_SOURCE_DIRECTORY_UNAVAILABLE"
  | "ERR_SOURCE_DIRECTORY_CHANGED"
  | "ERR_SOURCE_DIRECTORY_LIMIT"
  | "ERR_SOURCE_DIRECTORY_IO";
export interface NativeArchiveDirectoryModule {
  readonly protocolVersion: 1;
  /** Registers a fresh native UUID synchronously, before picker dispatch. */
  begin(): NativeDirectoryHandle;
  pickDirectoryAsync(requestId: NativeDirectoryHandle): Promise<{
    handle: NativeDirectoryHandle;
    name: string;
  } | null>;
  openChildrenAsync(
    handle: NativeDirectoryHandle,
    directory: NativeDirectoryToken | null,
  ): Promise<{
    cursor: NativeDirectoryCursor;
    identity: string;
  }>;
  nextChildrenAsync(
    handle: NativeDirectoryHandle,
    cursor: NativeDirectoryCursor,
  ): Promise<NativeDirectoryPage>;
  closeChildrenAsync(handle: NativeDirectoryHandle, cursor: NativeDirectoryCursor): Promise<void>;
  /** Validate original directory identity+membership stat again after the entire
   * disk inventory is built. null denotes the picked root. No successful partial
   * page may be retried after an error; dispose/reselect the entire handle. */
  verifyDirectoryAsync(
    handle: NativeDirectoryHandle,
    directory: NativeDirectoryToken | null,
  ): Promise<void>;
  readAsync(
    handle: NativeDirectoryHandle,
    token: NativeDirectoryToken,
    start: number,
    end: number,
  ): Promise<Uint8Array>;
  /** Logical fence is synchronous; actual IO is drained by closeAsync. */
  cancel(handle: NativeDirectoryHandle): void;
  closeAsync(handle: NativeDirectoryHandle): Promise<void>;
}
