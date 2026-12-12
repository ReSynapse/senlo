import {
  failArchivePreparation,
  disposeArchivePreparation,
} from "./archive-preparation-cleanup.ts";
import { createArchiveChunkProof } from "./archive-chunk-proof.ts";
import { proposedSourceDate } from "./source-date.ts";
import { sourceImportRoot, type SourceImportRoot } from "./contracts/mail-source-import.ts";
/** Raw Proton/EML/MBOX preflight. Source handles and bytes remain borrowed;
 * file/chunk/label/entry indexes live on disk. No API/provider port exists here.
 * A plan is returned only after every selected file and source item is scanned. */
import { z } from "zod";
import { ApiError } from "./api/client.ts";
import { ArchiveSha256, archiveSha256, ARCHIVE_CHUNK_BYTES } from "./archive-hash.ts";
import { encodeArchiveMetadata, decodeArchiveMetadata } from "./archive-metadata.ts";
import { archivePathKey, type IndexedArchiveSelection } from "./archive-selection.ts";
import type { ArchiveStore, ArchiveStoreFactory } from "./archive-store.ts";
import { sourceFolderSchema } from "./contracts/mail.ts";
import {
  mboxSpans,
  protonFolder,
  fileFolder,
  proposedDate,
  isoDate,
  type ArchiveFile,
} from "./mail-archive.ts";
import { MAX_IMPORT_MESSAGE_BYTES } from "./contracts/mail-transfer.ts";
import { PORTABLE_V2_LIMITS } from "./contracts/mail-archive-v2.ts";
import { ArchiveV2InventoryHash } from "./portable-v2-state.ts";
import { protonSourceFields, protonSourceLabels, type ProtonSourceLabel } from "./source-json.ts";
import {
  normalizeSourceMime,
  sourceMimeMetadata,
  SourceMimeError,
  type SourceMimeMetadata,
} from "./mail-source-mime.ts";
import { mboxCanonicalChunks, type MboxCursor } from "./mbox-source.ts";
import {
  SOURCE_PLAN_LIMITS,
  sourcePlanRecord as recordSchema,
  sourcePlanIssue as issueSchema,
  sourceRecordChunk as chunkSchema,
  sourcePlanFile as sourceFileSchema,
  type SourcePlanRecord,
} from "./mail-source-record.ts";
export { SOURCE_PLAN_LIMITS, type SourcePlanRecord } from "./mail-source-record.ts";
const count = z.number().int().nonnegative().safe(),
  hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const previewSchema = recordSchema
  .omit({
    normalized: true,
    metadata: true,
    generatedMetadata: true,
    source: true,
    mime: true,
    labelsIncomplete: true,
  })
  .extend({
    filenameShortened: z.boolean(),
    labelsShortened: z.boolean(),
    notesShortened: z.boolean(),
    metadataBytes: count,
    attachmentCount: count.nullable(),
    contentTruncated: z.boolean().nullable(),
    size: count.nullable(),
    sha256: hashSchema.nullable(),
    fingerprint: hashSchema,
  });
const ordinalKey = (index: number) => String(index).padStart(12, "0");
function invalid(message: string): never {
  throw new ApiError(422, "invalid_source_archive", message);
}
function changed(): never {
  throw new ApiError(
    409,
    "archive_source_changed",
    "Source bytes changed or became unavailable. Select and review the complete archive again.",
  );
}
class MetadataLimit extends Error {
  constructor() {
    super("Source metadata exceeds its supported size. Keep the original archive for review.");
  }
}
class MetadataEncoding extends Error {
  constructor() {
    super("Source metadata is not valid UTF-8. Keep its original bytes for review.");
  }
}
class LabelLimit extends Error {}
function sourceDate(headers: Uint8Array, file: ArchiveFile, notes: string[], legacyDates: boolean) {
  try {
    return (legacyDates ? proposedDate : proposedSourceDate)(headers, file, notes);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "invalid_archive") throw error;
    notes.push("No usable source or file date exists. This item requires source review.");
    return null;
  }
}
async function packet(store: ArchiveStore, key: string, bytes: Uint8Array) {
  for (let offset = 0; offset < bytes.length; offset += ARCHIVE_CHUNK_BYTES)
    if (
      !(await store.insert(
        key + "/part/" + ordinalKey(offset / ARCHIVE_CHUNK_BYTES),
        bytes.slice(offset, offset + ARCHIVE_CHUNK_BYTES),
      ))
    )
      invalid("Source index identity collided.");
  if (
    !(await store.insert(
      key + "/header",
      encodeArchiveMetadata({ size: bytes.length, sha256: archiveSha256(bytes) }, 512),
    ))
  )
    invalid("Source index identity collided.");
}
async function readPacket(store: ArchiveStore, key: string) {
  const encoded = await store.get(key + "/header");
  if (!encoded) invalid("Source index is incomplete.");
  const header = z
      .object({ size: count.max(SOURCE_PLAN_LIMITS.recordBytes), sha256: hashSchema })
      .strict()
      .parse(decodeArchiveMetadata(encoded, 512)),
    bytes = new Uint8Array(header.size);
  for (let offset = 0; offset < bytes.length; offset += ARCHIVE_CHUNK_BYTES) {
    const part = await store.get(key + "/part/" + ordinalKey(offset / ARCHIVE_CHUNK_BYTES));
    if (!part || part.length !== Math.min(ARCHIVE_CHUNK_BYTES, bytes.length - offset))
      invalid("Source index is incomplete.");
    bytes.set(part, offset);
  }
  if (archiveSha256(bytes) !== header.sha256) invalid("Source index integrity failed.");
  return bytes;
}
const systemNames: Record<string, string> = {
  "0": "Inbox",
  "1": "All drafts",
  "2": "All sent",
  "3": "Trash",
  "4": "Spam",
  "5": "All mail",
  "6": "Archive",
  "7": "Sent",
  "8": "Drafts",
  "9": "Outbox",
  "10": "Starred",
  "12": "Scheduled",
};
interface SourcePlanOptions {
  source: "proton" | "eml" | "mbox";
  store: ArchiveStoreFactory;
  signal?: AbortSignal;
  mboxDialect?: "mboxrd" | "mboxo";
  progress?: (message: string) => void;
  isCurrent?(): boolean;
  /** Exact captured scoped intent/owned journal root; never archive provenance. */
  expectedRoot?: SourceImportRoot;
}
const rootIdentity = (root: SourceImportRoot) => archiveSha256(encodeArchiveMetadata(root, 16384));
function preparationCurrent(options: SourcePlanOptions) {
  if (options.signal?.aborted || options.isCurrent?.() === false)
    throw Object.assign(new Error("Source archive planning stopped."), { name: "AbortError" });
}
function historyMismatch(originals: boolean): never {
  throw new ApiError(
    409,
    "source_review_changed",
    originals
      ? "The selected archive does not match this journal. Reselect its original files; keep the same journal."
      : "This device could not reproduce the saved source review. Keep the same journal and original files; restore its historical review before resuming.",
  );
}
export async function planSourceArchive(
  selection: IndexedArchiveSelection,
  options: SourcePlanOptions,
) {
  // Capture mutable caller settings and the complete canonical expected root
  // before any allocation or await. There is no public legacy-policy switch.
  const settings = { ...options, expectedRoot: undefined },
    expected =
      options.expectedRoot === undefined ? null : sourceImportRoot.parse(options.expectedRoot),
    expectedIdentity = expected ? rootIdentity(expected) : null;
  preparationCurrent(settings);
  const strict = await planSourceArchiveOnce(selection, settings, false);
  try {
    preparationCurrent(settings);
    const actual = strict.summary;
    if (!expected || rootIdentity(actual) === expectedIdentity) return strict;
    const sameOriginals =
      actual.source === expected.source &&
      actual.mboxDialect === expected.mboxDialect &&
      actual.sourceFilesSha256 === expected.sourceFilesSha256;
    await disposeArchivePreparation([() => strict.dispose()]);
    preparationCurrent(settings);
    if (!sameOriginals) historyMismatch(true);
  } catch (error) {
    return failArchivePreparation(error, [() => strict.dispose()]);
  }
  const legacy = await planSourceArchiveOnce(selection, settings, true);
  try {
    preparationCurrent(settings);
    if (rootIdentity(legacy.summary) !== expectedIdentity) historyMismatch(false);
    return legacy;
  } catch (error) {
    return failArchivePreparation(error, [() => legacy.dispose()]);
  }
}
async function planSourceArchiveOnce(
  selection: IndexedArchiveSelection,
  options: SourcePlanOptions,
  legacyDates: boolean,
) {
  let disposed = false,
    building = true,
    reading = false,
    disposing: Promise<void> | undefined,
    totalCount = 0,
    readyCount = 0,
    unrecognizedCount = 0,
    sourceBytes = 0,
    labelsPath: string | null = null;
  async function read<T>(work: () => Promise<T>) {
    current();
    if (reading)
      throw new ApiError(
        409,
        "source_read_in_progress",
        "Finish the current source read before starting another.",
      );
    reading = true;
    try {
      const result = await work();
      current();
      return result;
    } finally {
      reading = false;
    }
  }
  function current() {
    if (disposed || options.signal?.aborted || (building && options.isCurrent?.() === false))
      throw Object.assign(new Error("Source archive plan is closed."), { name: "AbortError" });
    selection.assertOpen();
  }
  current();
  const proofs = createArchiveChunkProof(current),
    store = await options.store(options.signal),
    inventory = new ArchiveV2InventoryHash(),
    sourceInventory = new ArchiveV2InventoryHash();
  async function dispose() {
    if (disposing) return disposing;
    disposed = true;
    inventory.destroy();
    sourceInventory.destroy();
    disposing = disposeArchivePreparation([() => proofs.dispose(), () => store.dispose()]);
    return disposing;
  }
  async function getFileInfo(path: string) {
    current();
    const bytes = await store.get("file/" + archivePathKey(path));
    current();
    if (!bytes) invalid("Source file index is incomplete.");
    const info = sourceFileSchema.parse(decodeArchiveMetadata(bytes, 256 * 1024));
    if (info.path !== path) invalid("Source file index identity collided.");
    return info;
  }
  async function verifiedFile(path: string): Promise<ArchiveFile> {
    const info = await getFileInfo(path),
      original = await selection.get(path);
    current();
    if (!original || original.size !== info.size) changed();
    let cachedIndex = -1,
      cached: Uint8Array | null = null,
      reading = false;
    return {
      path,
      size: info.size,
      lastModified: original.lastModified,
      async read(start, end) {
        current();
        if (reading) invalid("Finish the current source read before starting another.");
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          end < start ||
          end > info.size ||
          end - start > ARCHIVE_CHUNK_BYTES
        )
          invalid("Source read exceeds a chunk bound.");
        reading = true;
        try {
          const output = new Uint8Array(end - start);
          for (let offset = start; offset < end;) {
            const index = Math.floor(offset / ARCHIVE_CHUNK_BYTES);
            if (cachedIndex !== index) {
              const encoded = await store.get(
                "raw/" + archivePathKey(path) + "/" + ordinalKey(index),
              );
              current();
              if (!encoded) invalid("Source chunk index is incomplete.");
              const part = chunkSchema.parse(decodeArchiveMetadata(encoded, 512)),
                file = await selection.get(path);
              current();
              if (!file || file.size !== info.size) changed();
              const bytes = await file.read(
                index * ARCHIVE_CHUNK_BYTES,
                index * ARCHIVE_CHUNK_BYTES + part.size,
              );
              current();
              const proof = await proofs.prove(bytes);
              current();
              if (proof.bytes.length !== part.size || proof.sha256 !== part.sha256) changed();
              cached = proof.bytes;
              cachedIndex = index;
            }
            const left = offset - cachedIndex * ARCHIVE_CHUNK_BYTES,
              length = Math.min(end - offset, cached!.length - left);
            if (length <= 0) invalid("Source chunk layout is invalid.");
            output.set(cached!.subarray(left, left + length), offset - start);
            offset += length;
          }
          current();
          return output;
        } finally {
          reading = false;
        }
      },
    };
  }
  async function readText(path: string) {
    const file = await verifiedFile(path);
    if (file.size > SOURCE_PLAN_LIMITS.metadataBytes) throw new MetadataLimit();
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }),
      pieces: string[] = [];
    let units = 0;
    for (let start = 0; start < file.size; start += ARCHIVE_CHUNK_BYTES) {
      const bytes = await file.read(start, Math.min(start + ARCHIVE_CHUNK_BYTES, file.size));
      current();
      let value: string;
      try {
        value = decoder.decode(bytes, { stream: true });
      } catch {
        throw new MetadataEncoding();
      }
      units += value.length;
      if (units > SOURCE_PLAN_LIMITS.metadataCodeUnits) throw new MetadataLimit();
      pieces.push(value);
    }
    try {
      pieces.push(decoder.decode());
    } catch {
      throw new MetadataEncoding();
    }
    current();
    const text = pieces.join("");
    if (text.length > SOURCE_PLAN_LIMITS.metadataCodeUnits) throw new MetadataLimit();
    return text;
  }
  async function recognized(path: string) {
    current();
    await store.insert("recognized/" + archivePathKey(path), new Uint8Array());
    current();
  }
  async function label(id: string): Promise<string> {
    const visiting = new Set<string>(),
      parents: ProtonSourceLabel[] = [];
    let currentId = id,
      result = "";
    for (;;) {
      current();
      if (visiting.has(currentId) || visiting.size >= SOURCE_PLAN_LIMITS.labelDepth)
        invalid("Proton labels contain a cycle or exceed supported ancestry depth.");
      visiting.add(currentId);
      const key = archivePathKey(currentId),
        cached = await store.get("label-path/" + key);
      current();
      if (cached) {
        const entry = z
          .object({ id: z.string(), path: z.string().max(1000) })
          .parse(decodeArchiveMetadata(cached, 256 * 1024));
        if (entry.id !== currentId) invalid("Label index identity collided.");
        result = entry.path;
        break;
      }
      const encoded = await store.get("label/" + key);
      current();
      if (!encoded) {
        result = systemNames[currentId] ?? "Proton label " + currentId;
        break;
      }
      const item = decodeArchiveMetadata(encoded, 1024 * 1024) as ProtonSourceLabel;
      if (item.ID !== currentId) invalid("Label index identity collided.");
      if (item.Path || !item.ParentID) {
        result = item.Path || item.Name;
        break;
      }
      parents.push(item);
      currentId = item.ParentID;
    }
    if (result.length > 1000) throw new LabelLimit();
    for (const parent of parents.reverse()) {
      result += "/" + parent.Name;
      if (result.length > 1000) throw new LabelLimit();
      await store.insert(
        "label-path/" + archivePathKey(parent.ID),
        encodeArchiveMetadata({ id: parent.ID, path: result }, 256 * 1024),
      );
    }
    return result;
  }
  async function scanEml(path: string) {
    const info = await getFileInfo(path),
      file = await verifiedFile(path);
    if (info.size > MAX_IMPORT_MESSAGE_BYTES)
      return { mime: null, headers: await file.read(0, Math.min(256 * 1024, file.size)), file };
    const chunks = [];
    let headers = new Uint8Array();
    for (let index = 0; index < info.chunks; index++) {
      const encoded = await store.get("raw/" + archivePathKey(path) + "/" + ordinalKey(index));
      current();
      if (!encoded) invalid("Source chunk index is incomplete.");
      const part = chunkSchema.parse(decodeArchiveMetadata(encoded, 512));
      chunks.push({ ...part, cursor: null });
      if (index === 0)
        headers = new Uint8Array((await file.read(0, part.size)).subarray(0, 256 * 1024));
    }
    return { mime: { size: info.size, sha256: info.sha256, chunks }, headers, file };
  }

  async function mimeChunk(value: Pick<SourcePlanRecord, "mime" | "source">, index: number) {
    current();
    const part = value.mime?.chunks[index];
    if (!Number.isSafeInteger(index) || index < 0 || !value.source || !part)
      invalid("Source MIME chunk is unavailable.");
    const file = await verifiedFile(value.source.path);
    let bytes: Uint8Array;
    if (value.source.dialect) {
      if (!part.cursor) invalid("MBOX checkpoint is unavailable.");
      const iterator = mboxCanonicalChunks(file, {
        start: value.source.start,
        end: value.source.end,
        dialect: value.source.dialect,
        cursor: part.cursor,
        signal: options.signal,
      });
      try {
        const result = await iterator.next();
        if (result.done) changed();
        bytes = result.value.bytes;
      } finally {
        await iterator.return(undefined);
      }
    } else
      bytes = await file.read(index * ARCHIVE_CHUNK_BYTES, index * ARCHIVE_CHUNK_BYTES + part.size);
    current();
    const proof = await proofs.prove(bytes);
    current();
    if (proof.bytes.length !== part.size || proof.sha256 !== part.sha256) changed();
    return proof.bytes;
  }
  async function save(input: Omit<SourcePlanRecord, "ordinal" | "normalized">) {
    current();
    if (
      !input.issue &&
      (!input.mime || input.mime.size === 0 || input.receivedAt === null || input.labelsIncomplete)
    )
      invalid("A source candidate lacks required reviewed state.");
    if (totalCount >= PORTABLE_V2_LIMITS.messages)
      invalid("The archive exceeds the supported source-item count.");
    if (input.filename.length > 1000 && !input.issue) {
      input.issue = "too_large";
      input.notes.push(
        "The source path exceeds the journal filename bound; keep the original source for review.",
      );
    }
    let normalized: SourcePlanRecord["normalized"] = null,
      normalizedMetadata: SourceMimeMetadata | null = null;
    if (!input.issue) {
      let decoded: Awaited<ReturnType<typeof normalizeSourceMime>> | undefined;
      try {
        decoded = await normalizeSourceMime(
          {
            size: input.mime!.size,
            sha256: input.mime!.sha256,
            chunk: (index) => mimeChunk(input, index),
          },
          { signal: options.signal },
        );
        current();
        normalizedMetadata = decoded.metadata;
        let bytes: Uint8Array;
        try {
          bytes = encodeArchiveMetadata(normalizedMetadata, SOURCE_PLAN_LIMITS.recordBytes);
        } catch {
          throw new SourceMimeError(
            "too_large",
            "Normalized source metadata exceeds the supported record bound; its exact original remains indexed.",
          );
        }
        const key = "normalized/" + ordinalKey(totalCount);
        await packet(store, key, bytes);
        current();
        for (const [fileIndex, file] of normalizedMetadata.attachments.entries())
          for (let chunkIndex = 0; chunkIndex < file.chunks.length; chunkIndex++) {
            current();
            const bytes = decoded.fileChunk(fileIndex, chunkIndex);
            if (
              !(await store.insert(
                "decoded/" +
                  ordinalKey(totalCount) +
                  "/" +
                  ordinalKey(fileIndex) +
                  "/" +
                  ordinalKey(chunkIndex),
                bytes,
              ))
            )
              invalid("Decoded source file identity collided.");
            current();
          }
        normalized = {
          size: bytes.length,
          sha256: archiveSha256(bytes),
          attachmentCount: normalizedMetadata.attachments.length,
        };
      } catch (error) {
        if (!(error instanceof SourceMimeError)) throw error;
        input.issue = error.issue;
        input.notes.push(error.message);
        normalizedMetadata = null;
      } finally {
        decoded?.dispose();
      }
    }
    const saved = recordSchema.parse({ ...input, normalized, ordinal: totalCount }),
      bytes = encodeArchiveMetadata(saved, SOURCE_PLAN_LIMITS.recordBytes),
      fingerprint = archiveSha256(bytes);
    await packet(store, "entry/" + ordinalKey(totalCount), bytes);
    current();
    const {
      metadata,
      generatedMetadata: _,
      source: _source,
      mime,
      labelsIncomplete,
      normalized: _normalized,
      ...rest
    } = saved;
    const preview = previewSchema.parse({
      ...rest,
      fingerprint,
      filename: saved.filename.slice(0, 500),
      filenameShortened: saved.filename.length > 500,
      labels: saved.labels.slice(0, 10).map((value) => value.slice(0, 200)),
      labelsShortened:
        labelsIncomplete ||
        saved.labelCount > 10 ||
        saved.labels.some((value) => value.length > 200),
      notes: saved.notes.slice(0, 10).map((value) => value.slice(0, 200)),
      notesShortened: saved.notes.length > 10 || saved.notes.some((value) => value.length > 200),
      metadataBytes: metadata?.size ?? 0,
      attachmentCount: normalized?.attachmentCount ?? null,
      contentTruncated: normalizedMetadata?.contentTruncated ?? null,
      size: mime?.size ?? null,
      sha256: mime?.sha256 ?? null,
    });
    if (
      !(await store.insert(
        "preview/" + ordinalKey(totalCount),
        encodeArchiveMetadata(preview, SOURCE_PLAN_LIMITS.previewBytes),
      ))
    )
      invalid("Source item identity collided.");
    inventory.add(saved.sourceKey, fingerprint);
    totalCount++;
    if (!saved.issue) readyCount++;
    options.progress?.("Reviewed " + totalCount + " source items…");
  }
  try {
    current();
    // Hash each selected file once, saving bounded chunk proofs on disk. A
    // parser subsequently consumes only those reviewed chunks, including MBOX.
    let scannedBytes = 0,
      scannedFiles = 0;
    for await (const path of selection.filenames()) {
      current();
      const file = await selection.get(path);
      current();
      if (!file) changed();
      sourceBytes += file.size;
      if (!Number.isSafeInteger(sourceBytes) || sourceBytes > PORTABLE_V2_LIMITS.logicalBytes)
        invalid("Selected source bytes exceed the supported archive bound.");
      const hash = new ArchiveSha256();
      let chunks = 0;
      try {
        for (let offset = 0; offset < file.size; offset += ARCHIVE_CHUNK_BYTES) {
          const bytes = await file.read(offset, Math.min(offset + ARCHIVE_CHUNK_BYTES, file.size));
          current();
          const proof = await proofs.prove(bytes);
          current();
          hash.update(proof.bytes);
          if (
            !(await store.insert(
              "raw/" + archivePathKey(path) + "/" + ordinalKey(chunks++),
              encodeArchiveMetadata({ size: proof.bytes.length, sha256: proof.sha256 }, 512),
            ))
          )
            invalid("Source chunk identity collided.");
          scannedBytes += proof.bytes.length;
          options.progress?.(
            "Verified " +
              scannedBytes.toLocaleString() +
              " source bytes in " +
              scannedFiles +
              " complete files…",
          );
        }
        current();
        const info = {
            path,
            size: file.size,
            sha256: hash.digest(),
            chunks,
            lastModified: file.lastModified,
          },
          encoded = encodeArchiveMetadata(info, 256 * 1024);
        if (!(await store.insert("file/" + archivePathKey(path), encoded)))
          invalid("Source file identity collided.");
        sourceInventory.add(archivePathKey(path), archiveSha256(encoded));
        scannedFiles++;
      } finally {
        hash.destroy();
      }
    }
    if (options.source === "proton") {
      for await (const path of selection.filenames())
        if (/(^|\/)labels\.json$/i.test(path)) {
          if (labelsPath !== null)
            invalid("Select one Proton export, including exactly one labels.json.");
          labelsPath = path;
        }
      if (labelsPath === null) invalid("Select one Proton export, including labels.json.");
      const text = await readText(labelsPath);
      for (const item of protonSourceLabels(text)) {
        current();
        if (
          !(await store.insert(
            "label/" + archivePathKey(item.ID),
            encodeArchiveMetadata(item, 1024 * 1024),
          ))
        )
          invalid("Proton label identifiers are duplicated.");
      }
      await recognized(labelsPath);
      const root = labelsPath.slice(0, -"labels.json".length);
      for await (const path of selection.filenames())
        if (path.startsWith(root) && /\.(metadata|meta)\.json$/i.test(path)) {
          current();
          await recognized(path);
          const reference = await getFileInfo(path),
            expectedPath = path.replace(/\.(metadata|meta)\.json$/i, ".eml"),
            notes: string[] = [];
          let file: ArchiveFile | null = null,
            issue: z.output<typeof issueSchema> | null = null,
            fields: ReturnType<typeof protonSourceFields> | null = null;
          try {
            file = await selection.getFolded(expectedPath);
          } catch (error) {
            if (error instanceof ApiError && error.status === 422) {
              issue = "invalid_metadata";
              notes.push("The EML companion path is ambiguous by case.");
            } else throw error;
          }
          if (file) await recognized(file.path);
          let sourceText: string | null = null;
          try {
            sourceText = await readText(path);
          } catch (error) {
            if (!(error instanceof MetadataLimit) && !(error instanceof MetadataEncoding))
              throw error;
            issue = error instanceof MetadataLimit ? "too_large" : "invalid_metadata";
            notes.push(
              "Source metadata could not be interpreted safely; its exact source file remains indexed.",
            );
          }
          if (sourceText !== null) {
            try {
              fields = protonSourceFields(sourceText);
            } catch {
              issue = "invalid_metadata";
              notes.push(
                "Source JSON could not be interpreted safely; its exact source file remains indexed.",
              );
            }
          }
          sourceText = null;
          const payload = fields?.payload;
          if (!issue) {
            if (fields?.version !== 1 || typeof payload?.ID !== "string" || !payload.LabelIDs)
              issue = "invalid_metadata";
            else if (payload.WriterType !== 0)
              issue = payload.WriterType === 2 ? "encrypted_source" : "unsupported_format";
            else if (payload.labelsOverflow) issue = "too_large";
          }
          if (payload?.WriterType === 1)
            notes.push(
              "Proton could not assemble an EML. Individual body/attachment files need review; they are not classified as successfully decrypted EML.",
            );
          if (!issue && (!file || file.size === 0)) issue = "missing_content";
          const scanned = file ? await scanEml(file.path) : null;
          if (file && !scanned?.mime) issue = "too_large";
          const labels: string[] = [];
          let labelsIncomplete = !payload?.LabelIDs || (payload.labelsOverflow ?? false),
            labelWarning = false;
          if (payload?.labelsOverflow)
            notes.push("The source label count exceeds 1000; the item requires source review.");
          for (const id of payload?.LabelIDs ?? []) {
            try {
              labels.push(await label(id));
            } catch (error) {
              if (!(error instanceof LabelLimit)) throw error;
              issue = "too_large";
              labelsIncomplete = true;
              if (!labelWarning) {
                notes.push("A source label path exceeds the supported label bound.");
                labelWarning = true;
              }
            }
          }
          const date = typeof payload?.Time === "number" ? isoDate(payload.Time * 1000) : null,
            sourceFile = file ?? (await verifiedFile(path));
          const receivedAt =
            date ??
            sourceDate(scanned?.headers ?? new Uint8Array(), sourceFile, notes, legacyDates);
          if (receivedAt === null && !issue) issue = "invalid_metadata";
          await save({
            sourceKey: archivePathKey(path),
            filename: file?.path ?? expectedPath,
            issue,
            notes,
            ...protonFolder(payload?.LabelIDs ?? [], notes),
            receivedAt,
            unread: payload?.Unread === 1,
            starred: payload?.LabelIDs?.includes("10") ?? false,
            labels,
            labelCount: payload?.labelCount ?? 0,
            labelsIncomplete,
            metadata: { path, size: reference.size, sha256: reference.sha256 },
            generatedMetadata: null,
            source: file ? { path: file.path, start: 0, end: file.size, dialect: null } : null,
            rawSize: file?.size ?? 0,
            mime: scanned?.mime ?? null,
          });
        }
      for await (const path of selection.filenames())
        if (
          path.startsWith(root) &&
          /\.eml$/i.test(path) &&
          !(await store.get("recognized/" + archivePathKey(path)))
        ) {
          await recognized(path);
          const scanned = await scanEml(path),
            notes = [
              "Proton message metadata is missing; source mailbox state cannot be inferred safely.",
            ];
          await save({
            sourceKey: archivePathKey(path),
            filename: path,
            issue: "invalid_metadata",
            notes,
            folder: "inbox",
            originFolder: "inbox",
            receivedAt: sourceDate(scanned.headers, scanned.file, notes, legacyDates),
            unread: false,
            starred: false,
            labels: [],
            labelCount: 0,
            labelsIncomplete: false,
            metadata: null,
            generatedMetadata: null,
            source: { path, start: 0, end: scanned.file.size, dialect: null },
            rawSize: scanned.file.size,
            mime: scanned.mime,
          });
        }
    } else {
      for await (const path of selection.filenames()) {
        current();
        if (options.source === "eml" && /\.eml$/i.test(path)) {
          await recognized(path);
          const scanned = await scanEml(path),
            notes: string[] = [],
            mapping = fileFolder(path, notes, "eml"),
            headers = new TextDecoder().decode(scanned.headers).split(/\r?\n\r?\n/, 1)[0]!;
          const labelsValid = mapping.labels.every((label) => label.length <= 1000),
            receivedAt = sourceDate(scanned.headers, scanned.file, notes, legacyDates);
          await save({
            sourceKey: archivePathKey(path),
            filename: path,
            issue:
              !scanned.mime || !labelsValid
                ? "too_large"
                : scanned.mime.size === 0
                  ? "missing_content"
                  : receivedAt === null
                    ? "invalid_metadata"
                    : null,
            notes,
            ...mapping,
            folder: sourceFolderSchema.parse(mapping.folder),
            labels: labelsValid ? mapping.labels : [],
            labelCount: mapping.labels.length,
            labelsIncomplete: !labelsValid,
            receivedAt,
            unread: !/^Status:[^\r\n]*R/im.test(headers),
            starred: /^X-Status:[^\r\n]*F/im.test(headers),
            metadata: null,
            generatedMetadata: null,
            source: { path, start: 0, end: scanned.file.size, dialect: null },
            rawSize: scanned.file.size,
            mime: scanned.mime,
          });
        } else if (options.source === "mbox" && /\.(mbox|mbx)$/i.test(path)) {
          await recognized(path);
          const file = await verifiedFile(path),
            dialect = options.mboxDialect ?? "mboxrd";
          let index = 0;
          for await (const span of mboxSpans(file, options.signal)) {
            current();
            const filename = path + "/" + String(++index).padStart(8, "0") + ".eml",
              hash = new ArchiveSha256(),
              chunks: { size: number; sha256: string; cursor: MboxCursor }[] = [];
            let size = 0,
              headers = new Uint8Array(),
              issue: z.output<typeof issueSchema> | null = null;
            try {
              for await (const part of mboxCanonicalChunks(file, {
                ...span,
                dialect,
                signal: options.signal,
              })) {
                current();
                size += part.bytes.length;
                if (size > MAX_IMPORT_MESSAGE_BYTES) {
                  if (chunks.length === 0)
                    headers = new Uint8Array(part.bytes.subarray(0, 256 * 1024));
                  issue = "too_large";
                  break;
                }
                const proof = await proofs.prove(part.bytes);
                current();
                if (chunks.length === 0)
                  headers = new Uint8Array(proof.bytes.subarray(0, 256 * 1024));
                hash.update(proof.bytes);
                chunks.push({
                  size: proof.bytes.length,
                  sha256: proof.sha256,
                  cursor: part.cursor,
                });
              }
              const notes: string[] = [],
                mapping = fileFolder(filename, notes, "mbox"),
                labelsValid = mapping.labels.every((label) => label.length <= 1000),
                mime = issue ? null : { size, sha256: hash.digest(), chunks };
              if (!labelsValid) issue = "too_large";
              if (!issue && size === 0) issue = "missing_content";
              const receivedAt = sourceDate(headers, file, notes, legacyDates);
              if (receivedAt === null && !issue) issue = "invalid_metadata";
              await save({
                sourceKey: archivePathKey(filename),
                filename,
                issue,
                notes,
                ...mapping,
                folder: sourceFolderSchema.parse(mapping.folder),
                labels: labelsValid ? mapping.labels : [],
                labelCount: mapping.labels.length,
                labelsIncomplete: !labelsValid,
                receivedAt,
                unread: !/^Status:[^\r\n]*R/im.test(new TextDecoder().decode(headers)),
                starred: /^X-Status:[^\r\n]*F/im.test(new TextDecoder().decode(headers)),
                metadata: null,
                generatedMetadata: JSON.stringify({ mbox: { file: path, ...span, dialect } }),
                source: { path, start: span.start, end: span.end, dialect },
                rawSize: span.end - span.start,
                mime,
              });
            } finally {
              hash.destroy();
            }
          }
        }
      }
    }
    if (totalCount === 0) invalid("No source messages were found in the selected archive.");
    for await (const path of selection.filenames()) {
      current();
      if (!(await store.get("recognized/" + archivePathKey(path)))) {
        const file = await getFileInfo(path);
        if (
          !(await store.insert(
            "unrecognized/" + archivePathKey(path),
            encodeArchiveMetadata(file, 256 * 1024),
          ))
        )
          invalid("Source file identity collided.");
        unrecognizedCount++;
      }
    }
    current();
    const summary = {
      format: "senlo-source-plan-v2" as const,
      source: options.source,
      totalCount,
      readyCount,
      rejectedCount: totalCount - readyCount,
      unrecognizedCount,
      sourceFileCount: selection.count,
      sourceBytes,
      sourceFilesSha256: sourceInventory.digest(),
      inventorySha256: inventory.digest(),
      mboxDialect: options.source === "mbox" ? (options.mboxDialect ?? "mboxrd") : null,
      labels: labelsPath
        ? await getFileInfo(labelsPath).then(({ path, size, sha256 }) => ({
            pathSha256: archivePathKey(path),
            size,
            sha256,
          }))
        : null,
    };
    async function entry(ordinal: number) {
      current();
      if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= totalCount)
        invalid("Source item ordinal is invalid.");
      const value = recordSchema.parse(
        decodeArchiveMetadata(
          await readPacket(store, "entry/" + ordinalKey(ordinal)),
          SOURCE_PLAN_LIMITS.recordBytes,
        ),
      );
      current();
      if (value.ordinal !== ordinal) invalid("Source index identity is invalid.");
      return value;
    }
    async function normalized(ordinal: number) {
      const saved = await entry(ordinal);
      if (!saved.normalized || saved.issue)
        invalid("Normalized source MIME is unavailable for this item.");
      const bytes = await readPacket(store, "normalized/" + ordinalKey(ordinal));
      current();
      if (
        bytes.length !== saved.normalized.size ||
        archiveSha256(bytes) !== saved.normalized.sha256
      )
        invalid("Normalized source metadata integrity failed.");
      const value = sourceMimeMetadata.parse(
        decodeArchiveMetadata(bytes, SOURCE_PLAN_LIMITS.recordBytes),
      );
      if (value.attachments.length !== saved.normalized.attachmentCount)
        invalid("Normalized source file accounting is inconsistent.");
      return value;
    }
    // The captured intent fences preparation only. A fresh plan legitimately
    // gains its first immutable intent later when the user retains originals.
    building = false;
    return {
      get summary() {
        current();
        return { ...summary, labels: summary.labels ? { ...summary.labels } : null };
      },
      async page(after?: string, limit = 50) {
        return read(async () => {
          current();
          const page = await store.page({ prefix: "preview/", after, limit });
          current();
          return {
            entries: page.records.map((row) =>
              previewSchema.parse(
                decodeArchiveMetadata(row.bytes, SOURCE_PLAN_LIMITS.previewBytes),
              ),
            ),
            nextCursor: page.nextCursor,
          };
        });
      },
      async unrecognized(after?: string, limit = 50) {
        return read(async () => {
          current();
          const page = await store.page({ prefix: "unrecognized/", after, limit });
          current();
          return {
            files: page.records.map((row) =>
              sourceFileSchema.parse(decodeArchiveMetadata(row.bytes, 256 * 1024)),
            ),
            nextCursor: page.nextCursor,
          };
        });
      },
      async sourceFiles(after?: string, limit = 50) {
        return read(async () => {
          const page = await store.page({ prefix: "file/", after, limit });
          return {
            files: page.records.map((row) =>
              sourceFileSchema.parse(decodeArchiveMetadata(row.bytes, 256 * 1024)),
            ),
            nextCursor: page.nextCursor,
          };
        });
      },
      async sourceFilePart(path: string, index: number) {
        return read(async () => {
          const info = await getFileInfo(path),
            start = index * 32;
          if (
            !Number.isSafeInteger(index) ||
            index < 0 ||
            !Number.isSafeInteger(start) ||
            start >= info.chunks
          )
            invalid("Source file part is unavailable.");
          if (!(await selection.get(path))) changed();
          const chunks = [];
          for (let chunk = start; chunk < Math.min(start + 32, info.chunks); chunk++) {
            const bytes = await store.get("raw/" + archivePathKey(path) + "/" + ordinalKey(chunk));
            current();
            if (!bytes) invalid("Source chunk index is incomplete.");
            chunks.push(chunkSchema.parse(decodeArchiveMetadata(bytes, 512)));
          }
          return { index, chunks };
        });
      },
      async sourceFileChunk(path: string, index: number) {
        return read(async () => {
          const info = await getFileInfo(path);
          if (!Number.isSafeInteger(index) || index < 0 || index >= info.chunks)
            invalid("Source file chunk is unavailable.");
          const file = await verifiedFile(path),
            start = index * ARCHIVE_CHUNK_BYTES;
          return file.read(start, Math.min(start + ARCHIVE_CHUNK_BYTES, file.size));
        });
      },
      normalizedMetadata: (ordinal: number) => read(() => normalized(ordinal)),
      async attachmentChunk(ordinal: number, fileIndex: number, chunkIndex: number) {
        return read(async () => {
          const value = await normalized(ordinal),
            file = value.attachments[fileIndex],
            part = file?.chunks[chunkIndex];
          if (
            !Number.isSafeInteger(fileIndex) ||
            fileIndex < 0 ||
            !Number.isSafeInteger(chunkIndex) ||
            chunkIndex < 0 ||
            !part
          )
            invalid("Decoded source file chunk is unavailable.");
          const bytes = await store.get(
            "decoded/" +
              ordinalKey(ordinal) +
              "/" +
              ordinalKey(fileIndex) +
              "/" +
              ordinalKey(chunkIndex),
          );
          current();
          if (!bytes || bytes.length !== part.size || archiveSha256(bytes) !== part.sha256)
            invalid("Decoded source file integrity failed.");
          return new Uint8Array(bytes);
        });
      },
      entry: (ordinal: number) => read(() => entry(ordinal)),
      async metadata(ordinal: number) {
        return read(async () => {
          const value = await entry(ordinal);
          return value.metadata ? readText(value.metadata.path) : (value.generatedMetadata ?? "{}");
        });
      },
      async labelsMetadata() {
        return read(async () => {
          current();
          return labelsPath ? readText(labelsPath) : null;
        });
      },
      async mimeChunk(ordinal: number, index: number) {
        return read(async () => {
          return mimeChunk(await entry(ordinal), index);
        });
      },
      dispose,
    };
  } catch (error) {
    return failArchivePreparation(error, [dispose]);
  }
}
export type SourceArchivePlan = Awaited<ReturnType<typeof planSourceArchive>>;
