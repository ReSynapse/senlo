import { z } from "zod";
import { ApiError } from "../../../src/core/api/client.ts";
import {
  archivePathKey,
  archiveSourcePath,
  type ArchiveFilePort,
} from "../../../src/core/archive-selection.ts";
import {
  decodeArchiveMetadata,
  encodeArchiveMetadata,
} from "../../../src/core/archive-metadata.ts";
import type { ArchiveStore, ArchiveStoreFactory } from "../../../src/core/archive-store.ts";
import {
  NATIVE_DIRECTORY_LIMITS as limits,
  type NativeArchiveDirectoryModule,
  type NativeDirectoryEntry,
} from "../modules/senlo-archive-directory/src/types.ts";
import type { NativeArchiveCacheLease } from "./native-archive-leases.ts";
import type { NativeArchiveSelection } from "./native-archive-selection.ts";

export interface PreparedDirectorySelection extends NativeArchiveSelection {
  /** Run only after the caller has refreshed account/workspace authority. */
  prepare(): Promise<void>;
}
const entrySchema = z
  .object({
    kind: z.enum(["file", "directory"]),
    path: z.string().min(1).max(limits.pathCodeUnits),
    token: z.string().min(1).max(limits.tokenBytes),
    size: z.number().int().safe().nonnegative().nullable(),
    lastModified: z.number().int().safe().nullable(),
  })
  .strict();
const directorySchema = z.object({ path: z.string(), token: z.string().nullable() }).strict();
const proofSchema = z
  .object({
    identity: z.string().min(1).max(limits.tokenBytes),
    children: z.number().int().safe().nonnegative(),
  })
  .strict();
const uuid = z.uuid();
const fail = () =>
  new ApiError(
    409,
    "archive_source_changed",
    "The selected folder changed or could not be fully verified. Select and review it again.",
  );
const stopped = () =>
  Object.assign(new Error("Archive selection was stopped."), { name: "AbortError" });
const busy = () =>
  new ApiError(409, "archive_read_busy", "Finish the current archive operation first.");
const notReady = () =>
  new ApiError(
    409,
    "archive_directory_not_ready",
    "Finish verifying the entire selected folder first.",
  );
const ordinal = (prefix: string, index: number) => `${prefix}/${String(index).padStart(12, "0")}`;
const encode = (value: unknown) => encodeArchiveMetadata(value, limits.pageBytes);
const equal = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);
function utf8Length(value: string) {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit < 128) bytes++;
    else if (unit < 2048) bytes += 2;
    else if (
      unit >= 0xd800 &&
      unit <= 0xdbff &&
      i + 1 < value.length &&
      value.charCodeAt(i + 1) >= 0xdc00 &&
      value.charCodeAt(i + 1) <= 0xdfff
    ) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}
function checkedEntry(value: unknown, parent: string): NativeDirectoryEntry {
  const parsed = entrySchema.safeParse(value);
  if (!parsed.success) throw fail();
  const entry = parsed.data;
  const slash = entry.path.lastIndexOf("/"),
    parentPath = slash < 0 ? "" : entry.path.slice(0, slash);
  if (
    archiveSourcePath(entry.path) !== entry.path ||
    parentPath !== parent ||
    entry.path.split("/").length > limits.depth ||
    utf8Length(entry.token) > limits.tokenBytes ||
    (entry.kind === "file"
      ? entry.size === null || entry.lastModified === null
      : entry.size !== null)
  )
    throw fail();
  if (encodeArchiveMetadata(entry, limits.entryBytes).length > limits.entryBytes) throw fail();
  return entry;
}

/** Borrowed native documents; only the owned index/source lease is disposed.
 * Two complete enumerations detect membership changes without ordering assumptions.
 * This is not an atomic filesystem snapshot: native tokens revalidate every read,
 * and the shared source importer independently hashes all selected bytes. */
export function createNativeDirectorySelection(port: {
  native: NativeArchiveDirectoryModule;
  store: ArchiveStoreFactory;
  reserveCache: (kind: "source", signal?: AbortSignal) => Promise<NativeArchiveCacheLease>;
}) {
  return {
    async pick(
      isCurrent: () => boolean,
      signal?: AbortSignal,
    ): Promise<PreparedDirectorySelection | null> {
      if (!isCurrent() || signal?.aborted) return null;
      if (port.native.protocolVersion !== 1) throw fail();
      // Reserve native state synchronously, before the picker can be queued.
      // A delayed async picker invocation may only consume this reservation.
      const id = uuid.parse(port.native.begin());
      let closed = false,
        ready = false,
        preparing = false,
        reading = false;
      let fileCount = 0,
        directoryCount = 1,
        totalBytes = 0;
      let index: ArchiveStore | undefined, lease: NativeArchiveCacheLease | undefined;
      let sourceAllocation: Promise<NativeArchiveCacheLease> | undefined,
        indexAllocation: Promise<ArchiveStore> | undefined;
      let closing: Promise<void> | undefined, disposing: Promise<void> | undefined;
      const current = () => !closed && isCurrent() && !signal?.aborted;
      const check = () => {
        if (!current()) throw stopped();
        lease?.assertCurrent();
      };
      const fence = () => {
        closed = true;
        signal?.removeEventListener("abort", abort);
        port.native.cancel(id);
      };
      const closeNative = () => {
        fence();
        if (!closing)
          closing = port.native.closeAsync(id).catch((error) => {
            closing = undefined;
            throw error;
          });
        return closing;
      };
      const releaseIndex = async () => {
        await closeNative();
        if (indexAllocation) await indexAllocation.catch(() => undefined);
        await index?.dispose();
      };
      const dispose = () => {
        fence();
        signal?.removeEventListener("abort", abort);
        if (!disposing)
          disposing = (async () => {
            await closeNative();
            if (sourceAllocation) await sourceAllocation.catch(() => undefined);
            if (lease) await lease.dispose();
            else await releaseIndex();
          })().catch((error) => {
            disposing = undefined;
            throw error;
          });
        return disposing;
      };
      const abort = () => {
        void dispose().catch(() => undefined);
      };
      signal?.addEventListener("abort", abort, { once: true });
      let picked: Awaited<ReturnType<NativeArchiveDirectoryModule["pickDirectoryAsync"]>>;
      try {
        if (!current()) {
          await dispose();
          return null;
        }
        picked = await port.native.pickDirectoryAsync(id);
        if (!current() || !picked) {
          await dispose();
          return null;
        }
        if (
          picked.handle !== id ||
          typeof picked.name !== "string" ||
          !picked.name ||
          picked.name.length > limits.pathCodeUnits
        )
          throw fail();
      } catch (error) {
        await dispose();
        throw error;
      }
      const filename = picked.name;
      const saved = () => {
        check();
        if (!index) throw notReady();
        return index;
      };
      const insert = async (key: string, value: Uint8Array) => {
        if (!(await saved().insert(key, value))) throw fail();
        check();
      };
      const get = async (key: string) => {
        const bytes = await saved().get(key);
        check();
        if (!bytes) throw fail();
        return bytes;
      };
      const directory = async (n: number) =>
        directorySchema.parse(
          decodeArchiveMetadata(await get(ordinal("dir", n)), limits.pageBytes),
        );
      const enumerate = async (n: number, final: boolean) => {
        check();
        const dir = await directory(n);
        check();
        const opened = await port.native.openChildrenAsync(id, dir.token);
        check();
        if (
          !uuid.safeParse(opened.cursor).success ||
          typeof opened.identity !== "string" ||
          !opened.identity ||
          utf8Length(opened.identity) > limits.tokenBytes
        )
          throw fail();
        const proofKey = ordinal("proof", n);
        let expected: { identity: string; children: number } | undefined;
        if (final) {
          expected = proofSchema.parse(
            decodeArchiveMetadata(await get(proofKey), limits.pageBytes),
          );
          check();
          if (expected.identity !== opened.identity) throw fail();
        } else
          await insert(
            "identity/" + archivePathKey(opened.identity),
            encode({ identity: opened.identity, path: dir.path }),
          );
        let children = 0;
        while (true) {
          const page = await port.native.nextChildrenAsync(id, opened.cursor);
          check();
          if (
            !page ||
            !Array.isArray(page.entries) ||
            page.entries.length > limits.pageEntries ||
            typeof page.done !== "boolean" ||
            (!page.done && !page.entries.length)
          )
            throw fail();
          let pageBytes = 43; // canonical {entries,done} envelope, including the array
          // Only this bounded native page is held in memory. No partial page retries.
          const entries = page.entries.map((value) => {
            const entry = checkedEntry(value, dir.path);
            pageBytes += encodeArchiveMetadata(entry, limits.entryBytes).length;
            if (pageBytes > limits.pageBytes) throw fail();
            return entry;
          });
          for (const entry of entries) {
            check();
            const bytes = encode(entry),
              pathKey = archivePathKey(entry.path);
            if (final) {
              if (!equal(bytes, await get("path/" + pathKey))) throw fail();
              await insert("final/" + pathKey, new Uint8Array());
            } else {
              await insert("path/" + pathKey, bytes);
              await insert(
                "token/" + archivePathKey(entry.token),
                encode({ path: entry.path, token: entry.token }),
              );
              if (entry.kind === "directory") {
                if (directoryCount >= limits.directories) throw fail();
                await insert(
                  ordinal("dir", directoryCount++),
                  encode({ path: entry.path, token: entry.token }),
                );
              } else {
                if (fileCount >= limits.files || totalBytes + entry.size! > limits.logicalBytes)
                  throw fail();
                totalBytes += entry.size!;
                await insert(ordinal("file", fileCount++), bytes);
              }
            }
            children++;
          }
          if (page.done) break;
        }
        await port.native.closeChildrenAsync(id, opened.cursor);
        check();
        if (final) {
          if (children !== expected?.children) throw fail();
        } else await insert(proofKey, encode({ identity: opened.identity, children }));
      };
      const files: ArchiveFilePort = {
        get length() {
          check();
          if (!ready) throw notReady();
          return fileCount;
        },
        async get(n) {
          check();
          if (!ready) throw notReady();
          if (!Number.isSafeInteger(n)) throw fail();
          if (n < 0 || n >= fileCount) return null;
          try {
            const entry = entrySchema.parse(
              decodeArchiveMetadata(await get(ordinal("file", n)), limits.pageBytes),
            );
            check();
            if (entry.kind !== "file" || entry.size === null || entry.lastModified === null)
              throw fail();
            const size = entry.size,
              lastModified = entry.lastModified;
            return {
              path: entry.path,
              size,
              lastModified,
              async read(start, end) {
                check();
                if (reading) throw busy();
                if (
                  !Number.isSafeInteger(start) ||
                  !Number.isSafeInteger(end) ||
                  start < 0 ||
                  end < start ||
                  end > size ||
                  end - start > limits.readBytes
                )
                  throw new ApiError(
                    422,
                    "archive_read_bounds",
                    "The archive read exceeds one bounded chunk.",
                  );
                reading = true;
                try {
                  const bytes = await port.native.readAsync(id, entry.token, start, end);
                  check();
                  if (!(bytes instanceof Uint8Array) || bytes.length !== end - start) throw fail();
                  return new Uint8Array(bytes);
                } catch (error) {
                  await dispose();
                  throw error;
                } finally {
                  reading = false;
                }
              },
            };
          } catch (error) {
            await dispose();
            throw error;
          }
        },
      };
      return {
        filename,
        files,
        get size() {
          check();
          if (!ready) throw notReady();
          return totalBytes;
        },
        dispose,
        async prepare() {
          check();
          if (ready) return;
          if (preparing) throw busy();
          preparing = true;
          try {
            sourceAllocation = port.reserveCache("source", signal).then((value) => {
              lease = value;
              // Installed before any index allocation or native enumeration await.
              value.beforeDispose(releaseIndex);
              return value;
            });
            await sourceAllocation;
            check();
            indexAllocation = port.store(signal).then((value) => {
              index = value;
              return value;
            });
            await indexAllocation;
            check();
            await insert(ordinal("dir", 0), encode({ path: "", token: null }));
            for (let n = 0; n < directoryCount; n++) await enumerate(n, false);
            if (!fileCount)
              throw new ApiError(422, "archive_empty", "The selected folder contains no files.");
            for (let n = 0; n < directoryCount; n++) await enumerate(n, true);
            for (let n = 0; n < directoryCount; n++) {
              const dir = await directory(n);
              check();
              await port.native.verifyDirectoryAsync(id, dir.token);
              check();
            }
            await insert(
              "seal",
              encode({ files: fileCount, directories: directoryCount, bytes: totalBytes }),
            );
            check();
            ready = true;
          } catch (error) {
            await dispose();
            throw error;
          } finally {
            preparing = false;
          }
        },
      };
    },
  };
}
