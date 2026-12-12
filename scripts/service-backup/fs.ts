import { constants, type Stats } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  opendir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, parse, sep } from "node:path";
import {
  COMPLETE_FILE,
  LIMITS,
  dataFile,
  type ArchiveFilesPort,
  type FailureCode,
} from "./format.ts";
import { MAX_SEALED_MANIFEST_BYTES, MAX_SEALED_PART_BYTES } from "./codec.ts";

export const COMPLETE_TEMP_FILE = ".complete.tmp";
export class BackupFilesError extends Error {
  constructor(
    readonly code: Extract<FailureCode, "io_failed" | "corrupt_archive" | "unsupported_bound">,
    reason: string,
  ) {
    super(`backup_fs_${reason}`);
    this.name = "BackupFilesError";
  }
}
function fail(reason = "invalid"): never {
  throw new BackupFilesError("corrupt_archive", reason);
}
function io(error: unknown): never {
  if (error instanceof BackupFilesError) throw error;
  throw new BackupFilesError("io_failed", "operation_failed");
}
function same(a: Stats, b: Stats): boolean {
  return a.ino === b.ino && a.dev === b.dev;
}
function privateMode(stats: Stats, mode: number): boolean {
  return (
    (stats.mode & 0o777) === mode &&
    (typeof process.getuid !== "function" || stats.uid === process.getuid())
  );
}
function file(stats: Stats) {
  if (!stats.isFile() || stats.nlink !== 1 || !privateMode(stats, 0o600)) fail("file_invalid");
}
function name(
  value: string,
  allowTemporary: boolean,
): { relative: string; maximum: number; part: boolean } {
  if (value === COMPLETE_FILE || (allowTemporary && value === COMPLETE_TEMP_FILE))
    return { relative: value, maximum: MAX_SEALED_MANIFEST_BYTES, part: false };
  const matched = /^parts\/([0-9]{16})\.sbk$/.exec(value);
  if (!matched) fail("name_invalid");
  const sequence = Number(matched[1]);
  if (
    !Number.isSafeInteger(sequence) ||
    sequence < 1 ||
    sequence > LIMITS.dataParts ||
    dataFile(sequence) !== value
  )
    fail("name_invalid");
  return { relative: value, maximum: MAX_SEALED_PART_BYTES, part: true };
}

/** Offline private archive directory. Requires exclusive local process access;
 * Node lacks openat/renameat2, so this is not a hostile same-UID filesystem jail.
 * Every operation rechecks directory identities and opens leaf files NOFOLLOW.
 * Raw object keys are never accepted as paths. Existing archives are read-only;
 * createPrivateDirectory always requires a brand-new root. */
export class LocalArchiveFiles implements ArchiveFilesPort {
  readonly directory: string;
  #rootIdentity: Stats | undefined;
  #partsIdentity: Stats | undefined;

  constructor(directory: string) {
    if (
      !isAbsolute(directory) ||
      directory !== normalize(directory) ||
      directory === parse(directory).root ||
      directory.includes("\0")
    )
      fail("directory_invalid");
    this.directory = directory;
  }

  async #parents(path: string) {
    const root = parse(path).root;
    let current = root;
    for (const segment of path.slice(root.length).split(sep).filter(Boolean)) {
      current = join(current, segment);
      const stats = await lstat(current);
      if (!stats.isDirectory() || stats.isSymbolicLink()) fail("directory_invalid");
    }
  }
  async #directories() {
    await this.#parents(this.directory);
    const root = await lstat(this.directory);
    if (
      !root.isDirectory() ||
      !privateMode(root, 0o700) ||
      (this.#rootIdentity && !same(root, this.#rootIdentity))
    )
      fail("directory_changed");
    this.#rootIdentity ??= root;
    const parts = await lstat(join(this.directory, "parts"));
    if (
      !parts.isDirectory() ||
      parts.isSymbolicLink() ||
      !privateMode(parts, 0o700) ||
      (this.#partsIdentity && !same(parts, this.#partsIdentity))
    )
      fail("directory_changed");
    this.#partsIdentity ??= parts;
  }
  async #checkPath(path: string) {
    const stats = await lstat(path);
    file(stats);
    return stats;
  }
  async #openFile(relative: string): Promise<{ handle: FileHandle; initial: Stats }> {
    await this.#directories();
    const path = join(this.directory, relative),
      before = await this.#checkPath(path);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const initial = await handle.stat();
      file(initial);
      if (!same(before, initial)) fail("file_changed");
      return { handle, initial };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
  async #checkAfter(relative: string, handle: FileHandle, initial: Stats) {
    const after = await handle.stat(),
      path = await this.#checkPath(join(this.directory, relative));
    file(after);
    if (
      !same(initial, after) ||
      !same(after, path) ||
      initial.size !== after.size ||
      initial.mtimeMs !== after.mtimeMs ||
      initial.ctimeMs !== after.ctimeMs
    )
      fail("file_changed");
    await this.#directories();
  }
  async #syncDirectory(path: string) {
    const before = await lstat(path);
    if (!before.isDirectory() || before.isSymbolicLink() || !privateMode(before, 0o700))
      fail("directory_invalid");
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      if (!same(before, await handle.stat())) fail("directory_changed");
      await handle.sync();
      if (!same(before, await lstat(path))) fail("directory_changed");
    } finally {
      await handle.close();
    }
  }
  async #assertIncomplete() {
    try {
      await lstat(join(this.directory, COMPLETE_FILE));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      throw error;
    }
    fail("already_complete");
  }
  async createPrivateDirectory(): Promise<void> {
    try {
      await this.#parents(dirname(this.directory));
      await mkdir(this.directory, { mode: 0o700 });
      await chmod(this.directory, 0o700);
      await mkdir(join(this.directory, "parts"), { mode: 0o700 });
      await chmod(join(this.directory, "parts"), 0o700);
      await this.#directories();
    } catch (error) {
      io(error);
    }
  }

  async writeExclusive(
    relativeName: string,
    mode: 0o600,
    bytes: AsyncIterable<Uint8Array>,
  ): Promise<void> {
    let handle: FileHandle | undefined;
    try {
      const target = name(relativeName, true);
      if (relativeName === COMPLETE_FILE || mode !== 0o600) fail("write_invalid");
      await this.#directories();
      await this.#assertIncomplete();
      handle = await open(
        join(this.directory, target.relative),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        mode,
      );
      await handle.chmod(mode);
      const initial = await handle.stat();
      file(initial);
      let total = 0;
      for await (const chunk of bytes) {
        if (!(chunk instanceof Uint8Array)) fail("chunk_invalid");
        if (chunk.byteLength > target.maximum - total)
          throw new BackupFilesError("unsupported_bound", "file_too_large");
        let offset = 0;
        while (offset < chunk.byteLength) {
          const result = await handle.write(chunk, offset, chunk.byteLength - offset);
          if (result.bytesWritten < 1) throw new BackupFilesError("io_failed", "short_write");
          offset += result.bytesWritten;
        }
        total += chunk.byteLength;
      }
      if (total < 1) fail("empty_file");
      await handle.sync();
      const after = await handle.stat();
      file(after);
      const published = await this.#checkPath(join(this.directory, target.relative));
      if (!same(initial, after) || !same(after, published) || after.size !== total)
        fail("file_changed");
      await this.#directories();
    } catch (error) {
      io(error);
    } finally {
      await handle?.close();
    }
  }

  async readOwnedBounded(relativeName: string, maximumBytes: number): Promise<Uint8Array> {
    let opened: { handle: FileHandle; initial: Stats } | undefined;
    try {
      const target = name(relativeName, true);
      if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1) fail("bound_invalid");
      const maximum = Math.min(maximumBytes, target.maximum);
      opened = await this.#openFile(target.relative);
      if (opened.initial.size > maximum)
        throw new BackupFilesError("unsupported_bound", "file_too_large");
      const buffer = Buffer.alloc(opened.initial.size);
      let offset = 0;
      while (offset < buffer.length) {
        const result = await opened.handle.read(
          buffer,
          offset,
          Math.min(LIMITS.objectChunkBytes, buffer.length - offset),
          offset,
        );
        if (result.bytesRead === 0) fail("file_changed");
        offset += result.bytesRead;
      }
      const extra = await opened.handle.read(Buffer.alloc(1), 0, 1, offset);
      if (extra.bytesRead !== 0) fail("file_changed");
      await this.#checkAfter(target.relative, opened.handle, opened.initial);
      return buffer;
    } catch (error) {
      return io(error);
    } finally {
      await opened?.handle.close();
    }
  }

  async *readBounded(relativeName: string, maximumBytes: number): AsyncIterable<Uint8Array> {
    let opened: { handle: FileHandle; initial: Stats } | undefined;
    try {
      const target = name(relativeName, true);
      if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1) fail("bound_invalid");
      const maximum = Math.min(maximumBytes, target.maximum);
      opened = await this.#openFile(target.relative);
      if (opened.initial.size > maximum)
        throw new BackupFilesError("unsupported_bound", "file_too_large");
      let read = 0;
      while (true) {
        // The initial stat already bounds the file. Read one extra byte to
        // detect growth without reserving a full MiB for every short tail/EOF.
        const buffer = Buffer.alloc(
          Math.min(LIMITS.objectChunkBytes, opened.initial.size - read + 1),
        );
        const result = await opened.handle.read(buffer, 0, buffer.byteLength, read);
        if (result.bytesRead === 0) break;
        if (result.bytesRead > maximum - read)
          throw new BackupFilesError("unsupported_bound", "file_too_large");
        read += result.bytesRead;
        yield buffer.subarray(0, result.bytesRead);
      }
      if (read !== opened.initial.size) fail("file_changed");
      await this.#checkAfter(target.relative, opened.handle, opened.initial);
    } catch (error) {
      io(error);
    } finally {
      await opened?.handle.close();
    }
  }

  async *#walk(allowTemporary: boolean): AsyncIterable<string> {
    await this.#directories();
    let roots = 0,
      parts = false;
    const root = await opendir(this.directory);
    for await (const entry of root) {
      if (++roots > (allowTemporary ? 3 : 2)) fail("entries_invalid");
      if (entry.name === "parts") {
        parts = true;
        continue;
      }
      if (entry.name !== COMPLETE_FILE && !(allowTemporary && entry.name === COMPLETE_TEMP_FILE))
        fail("entries_invalid");
      await this.#checkPath(join(this.directory, entry.name));
      yield entry.name;
    }
    if (!parts) fail("entries_invalid");
    let count = 0;
    const directory = await opendir(join(this.directory, "parts"));
    for await (const entry of directory) {
      if (++count > LIMITS.dataParts)
        throw new BackupFilesError("unsupported_bound", "entries_too_many");
      const target = name(`parts/${entry.name}`, false);
      await this.#checkPath(join(this.directory, target.relative));
      yield target.relative;
    }
    await this.#directories();
  }
  async *filenames(): AsyncIterable<string> {
    try {
      yield* this.#walk(false);
    } catch (error) {
      io(error);
    }
  }
  async fsyncFilesAndDirectory(): Promise<void> {
    try {
      for await (const relative of this.#walk(true)) {
        const { handle, initial } = await this.#openFile(relative);
        try {
          await handle.sync();
          await this.#checkAfter(relative, handle, initial);
        } finally {
          await handle.close();
        }
      }
      await this.#syncDirectory(join(this.directory, "parts"));
      await this.#syncDirectory(this.directory);
    } catch (error) {
      io(error);
    }
  }
  /** Atomic no-replace link followed by unlink (Node has no rename-NOREPLACE).
   * Crash between these calls leaves complete+temp hardlinks; all readers fail
   * closed. Never remove/overwrite an existing complete file on failure. */
  async publishCompleteExclusive(
    temporaryName: string,
    completeName: typeof COMPLETE_FILE,
  ): Promise<void> {
    try {
      if (temporaryName !== COMPLETE_TEMP_FILE || completeName !== COMPLETE_FILE)
        fail("name_invalid");
      const { handle, initial } = await this.#openFile(temporaryName);
      try {
        if (initial.size < 1 || initial.size > MAX_SEALED_MANIFEST_BYTES) fail("manifest_invalid");
        await handle.sync();
        await this.#checkAfter(temporaryName, handle, initial);
      } finally {
        await handle.close();
      }
      await link(join(this.directory, temporaryName), join(this.directory, completeName));
      const temporary = await lstat(join(this.directory, temporaryName)),
        complete = await lstat(join(this.directory, completeName));
      if (
        !same(initial, temporary) ||
        !same(temporary, complete) ||
        temporary.nlink !== 2 ||
        !privateMode(complete, 0o600)
      )
        fail("publication_changed");
      await unlink(join(this.directory, temporaryName));
      await this.#checkPath(join(this.directory, completeName));
      await this.#directories();
      await this.#syncDirectory(this.directory);
    } catch (error) {
      io(error);
    }
  }
}
