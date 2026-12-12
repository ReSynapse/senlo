import { ApiError } from "./api/client.ts";
import {
  importEntryInput,
  MAX_IMPORT_MESSAGE_BYTES,
  MAX_IMPORT_METADATA_BYTES,
} from "./contracts/mail-transfer.ts";
import type { z } from "zod";
import { parsePortableArchive } from "./portable-mail-import.ts";
import { providerPlan } from "./mail-provider-plan.ts";
import type { Inflate } from "./mail-containers.ts";

/** Platforms own file access and hashing; this module has no DOM/Node imports. */
export interface ArchiveFile {
  path: string;
  size: number;
  lastModified: number;
  read(start: number, end: number): Promise<Uint8Array>;
}
export type ArchiveDigest = (bytes: Uint8Array) => Promise<string>;
export type ArchiveRejection =
  | "missing_content"
  | "encrypted_source"
  | "unsupported_format"
  | "invalid_metadata"
  | "too_large";
export interface ArchivePlanEntry {
  input: z.output<typeof importEntryInput>;
  issue: ArchiveRejection | null;
  notes: string[];
  read(): Promise<Uint8Array>;
  files?: { id: string; read(): Promise<Uint8Array> }[];
}
export interface ArchivePlan {
  source: "proton" | "eml" | "mbox" | "portable";
  entries: ArchivePlanEntry[];
  metadata: string;
  warnings: string[];
  unrecognizedFiles: string[];
}
/** Where the mail comes from. Set for guided imports; absent for journals
 * created before provider guidance, which keep their original interpretation. */
export type ImportProvider = "gmail" | "outlook" | "apple" | "other";
export interface Options {
  source: ArchivePlan["source"];
  hash: ArchiveDigest;
  signal?: AbortSignal;
  mboxDialect?: "mboxrd" | "mboxo";
  progress?: (items: number) => void;
  provider?: ImportProvider;
  inflate?: Inflate;
}
const encoder = new TextEncoder(),
  decoder = new TextDecoder();
const zeroHash = "0".repeat(64);
const fail = (message: string): never => {
  throw new ApiError(422, "invalid_archive", message);
};
function cancelled(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error("Archive operation cancelled."), { name: "AbortError" });
}
function path(value: string) {
  const normalized = value.replaceAll("\\", "/");
  if (
    normalized.startsWith("/") ||
    normalized.split("/").some((part) => part === ".." || part === "." || !part)
  )
    return fail("Archive paths must be relative and must not contain traversal segments.");
  return normalized;
}
function metadataLimit(value: string) {
  if (encoder.encode(value).length > MAX_IMPORT_METADATA_BYTES)
    fail(
      "Source metadata exceeds the supported item size. Keep the original archive; resolve this before migration.",
    );
  return value;
}
function isoDate(value: number) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) &&
    date.getUTCFullYear() >= 1 &&
    date.getUTCFullYear() <= 9999
    ? date.toISOString()
    : null;
}
function proposedDate(raw: Uint8Array, file: ArchiveFile, notes: string[]) {
  const headers = decoder
    .decode(raw.subarray(0, 256 * 1024))
    .split(/\r?\n\r?\n/, 1)[0]!
    .replace(/\r?\n[ \t]+/g, " ");
  const date = headers.match(/^Date:[ \t]*(.*)$/im)?.[1];
  const parsed = date ? isoDate(Date.parse(date)) : null;
  if (parsed) return parsed;
  const fallback = isoDate(file.lastModified);
  if (!fallback)
    fail("A message has no usable source or file date. Supply a dated source before migration.");
  notes.push(
    "No usable Date header: file modification time is proposed. The original header is retained.",
  );
  return fallback;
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
type Label = { ID: string; Name: string; ParentID?: string; Path?: string };
function labelPaths(labels: Label[]) {
  const byId = new Map(labels.map((label) => [label.ID, label]));
  const result = new Map<string, string>();
  function resolve(id: string, parents = new Set<string>()): string {
    const existing = result.get(id);
    if (existing) return existing;
    const label = byId.get(id);
    if (!label) return systemNames[id] ?? `Proton label ${id}`;
    if (parents.has(id)) return fail("Proton label metadata contains a parent cycle.");
    parents.add(id);
    const full =
      label.Path ||
      (label.ParentID ? `${resolve(label.ParentID, parents)}/${label.Name}` : label.Name);
    result.set(id, full);
    return full;
  }
  for (const label of labels) resolve(label.ID);
  return { get: (id: string) => result.get(id) ?? systemNames[id] ?? `Proton label ${id}` };
}
function protonFolder(ids: string[], notes: string[]) {
  const originFolder = ids.some((id) => id === "1" || id === "8" || id === "9" || id === "12")
    ? ("drafts" as const)
    : ids.some((id) => id === "2" || id === "7")
      ? ("sent" as const)
      : ("inbox" as const);
  if (ids.includes("9") || ids.includes("12"))
    notes.push("Outbox/scheduled messages become unscheduled drafts; import never sends them.");
  const folder = ids.includes("3")
    ? "trash"
    : originFolder === "drafts"
      ? "drafts"
      : ids.includes("4") && originFolder === "inbox"
        ? "spam"
        : ids.includes("6")
          ? "archive"
          : originFolder === "sent"
            ? "sent"
            : ids.includes("0")
              ? "inbox"
              : "archive";
  if (ids.includes("4"))
    notes.push(
      originFolder === "inbox"
        ? "The explicit Proton Spam label is preserved as historical Spam state; import never triggers delivery or automation."
        : "The Proton Spam label conflicts with Draft/Sent provenance. The original message role takes priority; all source labels remain preserved.",
    );
  return { folder, originFolder } as const;
}
async function protonPlan(files: Map<string, ArchiveFile>, options: Options): Promise<ArchivePlan> {
  const labelFiles = [...files.keys()].filter((name) => /(^|\/)labels\.json$/i.test(name));
  if (labelFiles.length !== 1)
    fail("Select one complete Proton export folder, including labels.json and message metadata.");
  const labelsFile = files.get(labelFiles[0]!)!;
  if (labelsFile.size > MAX_IMPORT_METADATA_BYTES)
    fail(
      "Proton label metadata is too large for this importer. Keep the archive and resolve this before migration.",
    );
  const labelsText = metadataLimit(decoder.decode(await labelsFile.read(0, labelsFile.size)));
  let labels: Label[];
  try {
    const parsed = JSON.parse(labelsText) as { Version?: number; Payload?: Label[] };
    if (
      parsed.Version !== 1 ||
      !Array.isArray(parsed.Payload) ||
      parsed.Payload.some(
        (label) =>
          !label ||
          typeof label.ID !== "string" ||
          typeof label.Name !== "string" ||
          (label.ParentID !== undefined && typeof label.ParentID !== "string") ||
          (label.Path !== undefined && typeof label.Path !== "string"),
      )
    )
      fail("Unsupported Proton label metadata.");
    labels = parsed.Payload!;
  } catch {
    return fail("labels.json is not supported Proton version 1 metadata.");
  }
  const names = labelPaths(labels),
    root = labelFiles[0]!.slice(0, -"labels.json".length);
  const recognized = new Set([labelFiles[0]!]),
    entries: ArchivePlanEntry[] = [];
  const metadataFiles = [...files.keys()]
    .filter((name) => name.startsWith(root) && /\.(?:metadata|meta)\.json$/i.test(name))
    .sort();
  for (const metadataPath of metadataFiles) {
    cancelled(options.signal);
    recognized.add(metadataPath);
    const metadataFile = files.get(metadataPath)!;
    if (metadataFile.size > MAX_IMPORT_METADATA_BYTES)
      fail(
        "A Proton metadata file exceeds the supported size. Keep it in the original export and resolve this before migration.",
      );
    const rawMetadata = metadataLimit(
      decoder.decode(await metadataFile.read(0, metadataFile.size)),
    );
    const emlPath = metadataPath.replace(/\.(?:metadata|meta)\.json$/i, ".eml"),
      file = files.get(emlPath);
    if (file) recognized.add(emlPath);
    let payload:
      | { ID?: string; WriterType?: number; Time?: number; Unread?: number; LabelIDs?: string[] }
      | undefined;
    let issue: ArchiveRejection | null = null,
      metadata = rawMetadata;
    try {
      const parsed = JSON.parse(rawMetadata) as { Version?: number; Payload?: typeof payload };
      payload = parsed.Payload;
      if (
        parsed.Version !== 1 ||
        !payload ||
        typeof payload.ID !== "string" ||
        !Array.isArray(payload.LabelIDs) ||
        payload.LabelIDs.some((id) => typeof id !== "string")
      )
        issue = "invalid_metadata";
      else if (payload.WriterType !== 0)
        issue =
          payload.WriterType === 1 || payload.WriterType === 2
            ? "encrypted_source"
            : "unsupported_format";
    } catch {
      issue = "invalid_metadata";
      metadata = metadataLimit(JSON.stringify({ unparsedProtonMetadata: rawMetadata }));
    }
    if (!file && !issue) issue = "missing_content";
    if (file?.size === 0 && !issue) issue = "missing_content";
    if (file && file.size > MAX_IMPORT_MESSAGE_BYTES) issue = "too_large";
    const bytes =
      file && file.size <= MAX_IMPORT_MESSAGE_BYTES
        ? await file.read(0, file.size)
        : new Uint8Array();
    const notes: string[] = [],
      ids = Array.isArray(payload?.LabelIDs)
        ? payload.LabelIDs.filter((id): id is string => typeof id === "string")
        : [];
    const sourceDate = typeof payload?.Time === "number" ? isoDate(payload.Time * 1000) : null;
    const receivedAt = sourceDate ?? proposedDate(bytes, file ?? metadataFile, notes);
    const input = importEntryInput.parse({
      sourceKey: await options.hash(encoder.encode(metadataPath)),
      filename: emlPath,
      size: file?.size ?? 0,
      sha256: bytes.length ? await options.hash(bytes) : zeroHash,
      metadata,
      ...protonFolder(ids, notes),
      receivedAt,
      unread: payload?.Unread === 1,
      starred: ids.includes("10"),
      labels: ids.map((id) => names.get(id)),
    });
    entries.push({
      input,
      issue,
      notes,
      read: async () => {
        cancelled(options.signal);
        if (!file) return fail("Original message file is missing.");
        return file.read(0, file.size);
      },
    });
    options.progress?.(entries.length);
  }
  // Orphan EMLs are visible failures, never silently omitted from reconciliation.
  for (const [name, file] of files)
    if (name.startsWith(root) && /\.eml$/i.test(name) && !recognized.has(name)) {
      recognized.add(name);
      const notes = [
        "Proton message metadata is missing; no mailbox state can be inferred safely.",
      ];
      entries.push({
        input: importEntryInput.parse({
          sourceKey: await options.hash(encoder.encode(name)),
          filename: name,
          sha256: zeroHash,
          size: file.size,
          receivedAt: proposedDate(new Uint8Array(), file, notes),
          metadata: "{}",
        }),
        issue: "invalid_metadata",
        notes,
        read: () => file.read(0, file.size),
      });
    }
  if (!entries.length) fail("No Proton message metadata or EML files were found in this folder.");
  return {
    source: "proton",
    entries,
    metadata: metadataLimit(
      JSON.stringify({
        format: "senlo-import-plan",
        version: 1,
        sourceMetadata: labelsText,
        unrecognizedFiles: [...files.keys()].filter((name) => !recognized.has(name)).sort(),
      }),
    ),
    warnings: [],
    unrecognizedFiles: [...files.keys()].filter((name) => !recognized.has(name)).sort(),
  };
}
function fileFolder(filename: string, notes: string[], source: Options["source"]) {
  const label = (filename.split("/").slice(-2, -1)[0] ?? "Archive").replace(/\.(?:mbox|mbx)$/i, "");
  const kind = label.toLowerCase();
  const historicalSpam = source === "mbox" && (kind === "spam" || kind === "junk");
  const folder = historicalSpam
    ? "spam"
    : ((["inbox", "sent", "drafts", "archive", "trash"] as const).find((name) => name === kind) ??
      "archive");
  if (historicalSpam)
    notes.push(
      `The explicit MBOX folder ${label} maps to Spam as historical archive state; MIME headers do not classify messages.`,
    );
  if (folder === "archive" && kind !== "archive")
    notes.push(
      `Source folder ${label} lands in Inbox, marked read; its name is retained as a source label.`,
    );
  return {
    folder,
    originFolder: folder === "sent" || folder === "drafts" ? folder : ("inbox" as const),
    labels: [label],
  };
}
async function emlEntry(
  file: ArchiveFile,
  options: Options,
  filename = file.path,
  metadata = "{}",
): Promise<ArchivePlanEntry> {
  cancelled(options.signal);
  const issue =
    file.size > MAX_IMPORT_MESSAGE_BYTES
      ? ("too_large" as const)
      : file.size === 0
        ? ("missing_content" as const)
        : null;
  const bytes = issue ? new Uint8Array() : await file.read(0, file.size),
    notes: string[] = [];
  const headers = decoder.decode(bytes.subarray(0, 256 * 1024)).split(/\r?\n\r?\n/, 1)[0]!;
  return {
    input: importEntryInput.parse({
      sourceKey: await options.hash(encoder.encode(filename)),
      filename,
      size: file.size,
      sha256: bytes.length ? await options.hash(bytes) : zeroHash,
      metadata,
      ...fileFolder(filename, notes, options.source),
      receivedAt: proposedDate(bytes, file, notes),
      unread: !/^Status:[^\r\n]*R/im.test(headers),
      starred: /^X-Status:[^\r\n]*F/im.test(headers),
    }),
    issue,
    notes,
    read: () => file.read(0, file.size),
  };
}

/** Byte offsets let a multi-gigabyte MBOX be scanned without loading it at once. */
async function* mboxSpans(file: ArchiveFile, signal?: AbortSignal) {
  let lineStart = 0,
    offset = 0,
    messageStart = -1,
    line = "",
    envelope = "",
    longLine = false,
    prefix = 0,
    possibleDelimiter = true;
  const delimiter =
    /^From \S+ (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2} \d{2}:\d{2}(?::\d{2})?(?: [+-]\d{4})? \d{4}(?: .*)?\r?$/;
  for (let start = 0; start < file.size; start += 64 * 1024) {
    cancelled(signal);
    const chunk = await file.read(start, Math.min(file.size, start + 64 * 1024));
    for (const byte of chunk) {
      offset++;
      if (byte !== 10) {
        // Only an exact raw "From " prefix can be an envelope. Do not allocate
        // body-line strings or run the full regex for every noncandidate line.
        if (possibleDelimiter) {
          if (prefix < 5) {
            if (byte !== "From ".charCodeAt(prefix)) possibleDelimiter = false;
            else if (++prefix === 5) line = "From ";
          } else if (line.length < 2048) line += String.fromCharCode(byte);
          else longLine = true;
        }
        continue;
      }
      if (possibleDelimiter && !longLine && delimiter.test(line)) {
        if (messageStart >= 0) yield { start: messageStart, end: lineStart, envelope };
        else if (lineStart !== 0)
          fail(
            "MBOX must start with a supported From separator. Choose the original EML export if this archive uses another dialect.",
          );
        envelope = line.replace(/\r$/, "");
        messageStart = offset;
      }
      line = "";
      longLine = false;
      prefix = 0;
      possibleDelimiter = true;
      lineStart = offset;
    }
  }
  if (messageStart < 0) return fail("No supported MBOX message separators were found.");
  yield { start: messageStart, end: file.size, envelope };
}
function unquoteMbox(bytes: Uint8Array, dialect: "mboxrd" | "mboxo") {
  // MBOX escape syntax is ASCII. Copy all other bytes exactly, including MIME
  // transfer encodings and original CRLF/LF line endings.
  const result = new Uint8Array(bytes.length);
  let write = 0,
    lineStart = true;
  for (let read = 0; read < bytes.length; read++) {
    if (lineStart && bytes[read] === 62) {
      let next = read;
      while (bytes[next] === 62) next++;
      const from =
        bytes[next] === 70 &&
        bytes[next + 1] === 114 &&
        bytes[next + 2] === 111 &&
        bytes[next + 3] === 109 &&
        bytes[next + 4] === 32;
      if (from && (dialect === "mboxrd" || next === read + 1)) read++;
    }
    const byte = bytes[read]!;
    result[write++] = byte;
    lineStart = byte === 10;
  }
  return result.slice(0, write);
}
export async function planMailArchive(
  selected: readonly ArchiveFile[],
  options: Options,
): Promise<ArchivePlan> {
  cancelled(options.signal);
  const suppliedHash = options.hash;
  options = {
    ...options,
    hash: async (bytes) => {
      cancelled(options.signal);
      const digest = await suppliedHash(bytes);
      cancelled(options.signal);
      return digest;
    },
  };
  const files = new Map<string, ArchiveFile>();
  for (const file of selected) {
    const name = path(file.path);
    if (files.has(name))
      return fail("Two selected files have the same archive path. Select one complete archive.");
    files.set(name, {
      ...file,
      path: name,
      read: async (start, end) => {
        cancelled(options.signal);
        const bytes = await file.read(start, end);
        cancelled(options.signal);
        return bytes;
      },
    });
  }
  if (options.source === "proton") return protonPlan(files, options);
  if (options.source === "portable")
    return parsePortableArchive([...files.values()], options.hash, options.signal);
  if (options.provider) return providerPlan(files, options);
  const entries: ArchivePlanEntry[] = [],
    recognized = new Set<string>();
  for (const [name, file] of files) {
    cancelled(options.signal);
    if (options.source === "eml" && /\.eml$/i.test(name)) {
      recognized.add(name);
      entries.push(await emlEntry(file, options));
    } else if (options.source === "mbox" && /\.(?:mbox|mbx)$/i.test(name)) {
      recognized.add(name);
      let index = 0;
      for await (const span of mboxSpans(file, options.signal)) {
        const ordinal = ++index,
          size = span.end - span.start;
        const read = async () =>
          unquoteMbox(await file.read(span.start, span.end), options.mboxDialect ?? "mboxrd");
        // The largest allocation is bounded per message, not per mailbox.
        const canonicalSize = size <= MAX_IMPORT_MESSAGE_BYTES ? (await read()).length : size;
        const child: ArchiveFile = {
          path: `${name}/${String(ordinal).padStart(8, "0")}.eml`,
          size: canonicalSize,
          lastModified: file.lastModified,
          read: async (start, end) => (await read()).slice(start, end),
        };
        entries.push(
          await emlEntry(
            child,
            options,
            child.path,
            JSON.stringify({
              mbox: { file: name, ...span, dialect: options.mboxDialect ?? "mboxrd" },
            }),
          ),
        );
        options.progress?.(entries.length);
      }
    }
    options.progress?.(entries.length);
  }
  if (!entries.length) fail(`No ${options.source.toUpperCase()} messages were found.`);
  return {
    source: options.source,
    entries,
    metadata: metadataLimit(
      JSON.stringify({
        format: "senlo-import-plan",
        version: 1,
        mboxDialect: options.source === "mbox" ? (options.mboxDialect ?? "mboxrd") : null,
        unrecognizedFiles: [...files.keys()].filter((name) => !recognized.has(name)).sort(),
      }),
    ),
    warnings:
      options.source === "mbox"
        ? [
            "MBOX dialect determines From-line unescaping. Review mboxrd/mboxo before importing; MIME and original separator/offset metadata are retained.",
          ]
        : [],
    unrecognizedFiles: [...files.keys()].filter((name) => !recognized.has(name)).sort(),
  };
}

// Shared source interpretation; the default v1 planner remains intact while
// the disk-backed planner replaces its aggregate selection/report storage.
export { mboxSpans, protonFolder, fileFolder, proposedDate, isoDate, unquoteMbox };
