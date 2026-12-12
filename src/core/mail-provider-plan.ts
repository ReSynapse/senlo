/** Guided provider imports (ADR 0163): Gmail Takeout, Apple Mail bundles,
 * Thunderbird folders, Outlook EML and other MBOX/EML exports. The plan uses
 * the same journal, upload and recovery protocol as every v1 import; only
 * file discovery and the proposed folder/flag mapping differ. */
import { ApiError } from "./api/client.ts";
import { importEntryInput, MAX_IMPORT_MESSAGE_BYTES } from "./contracts/mail-transfer.ts";
import { gmailMapping, splitGmailLabels, topHeader } from "./gmail-labels.ts";
import {
  mboxSpans,
  proposedDate,
  unquoteMbox,
  type ArchiveFile,
  type ArchivePlan,
  type ArchivePlanEntry,
  type Options,
} from "./mail-archive.ts";
import { expandContainers } from "./mail-containers.ts";
import { MAX_IMPORT_METADATA_BYTES } from "./contracts/mail-transfer.ts";

type Folder = "inbox" | "sent" | "drafts" | "archive" | "trash" | "spam";
const encoder = new TextEncoder(),
  decoder = new TextDecoder();
const zeroHash = "0".repeat(64);
/** Plan metadata keeps at most this many unrecognized paths, plus their count. */
const LISTED_UNRECOGNIZED = 200;

function cancelled(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error("Archive operation cancelled."), { name: "AbortError" });
}
// Common folder names across Apple Mail, Thunderbird, Outlook and webmail exports.
const folderNames: Record<string, Folder> = {
  inbox: "inbox",
  posteingang: "inbox",
  sent: "sent",
  "sent mail": "sent",
  "sent messages": "sent",
  "sent items": "sent",
  drafts: "drafts",
  draft: "drafts",
  archive: "archive",
  archives: "archive",
  trash: "trash",
  bin: "trash",
  deleted: "trash",
  "deleted items": "trash",
  "deleted messages": "trash",
  spam: "spam",
  junk: "spam",
  "junk email": "spam",
  "junk e-mail": "spam",
  "bulk mail": "spam",
};
/** Apple `Name.mbox/mbox` bundles and Thunderbird `Parent.sbd/Child` folders
 * keep their whole path as the source label. */
export function mailboxLabel(path: string) {
  const parts = path.split("/");
  let base = parts.pop()!;
  if (base === "mbox" && /\.mbox$/i.test(parts.at(-1) ?? "")) base = parts.pop()!;
  const names = [base.replace(/\.(?:mbox|mbx)$/i, "")];
  while (parts.length && /\.(?:sbd|mbox)$/i.test(parts.at(-1)!))
    names.unshift(parts.pop()!.replace(/\.(?:sbd|mbox)$/i, ""));
  return names.join("/");
}
function folderFor(label: string, mbox: boolean, notes: string[]) {
  const name = label.split("/").at(-1)!.trim().toLowerCase();
  let folder: Folder = folderNames[name] ?? "archive";
  if (folder === "spam" && !mbox) folder = "archive";
  if (folder === "spam")
    notes.push(
      `The ${label} folder maps to Spam as historical state; headers never classify mail.`,
    );
  else if (folder === "archive" && name !== "archive" && name !== "archives")
    notes.push(`${label} lands in Inbox, marked read, and stays as a source label.`);
  return {
    folder,
    originFolder: folder === "sent" || folder === "drafts" ? folder : ("inbox" as const),
    labels: [label],
  };
}
/** Read/star state from mbox client headers. Unknown state imports as read. */
function clientFlags(headers: string) {
  const mozilla = topHeader(headers, "X-Mozilla-Status");
  if (mozilla && /^[0-9a-f]{1,4}$/i.test(mozilla)) {
    const value = Number.parseInt(mozilla, 16);
    return { known: true, unread: !(value & 1), starred: Boolean(value & 4) };
  }
  const status = topHeader(headers, "Status"),
    extra = topHeader(headers, "X-Status");
  if (status === null && extra === null) return { known: false, unread: false, starred: false };
  return {
    known: true,
    unread: status !== null && !status.includes("R"),
    starred: Boolean(extra?.includes("F")),
  };
}
function isMboxName(path: string) {
  const base = path.split("/").at(-1)!;
  return /\.(?:mbox|mbx)$/i.test(base) || base === "mbox";
}
/** Thunderbird keeps mbox files without an extension; only a leading
 * separator makes such a file a mailbox. */
async function sniffMbox(file: ArchiveFile) {
  const base = file.path.split("/").at(-1)!;
  if (base.includes(".") || file.size < 5) return false;
  return decoder.decode(await file.read(0, 5)) === "From ";
}

export async function providerPlan(
  files: Map<string, ArchiveFile>,
  options: Options,
): Promise<ArchivePlan> {
  const mbox = options.source === "mbox",
    dialect = options.mboxDialect ?? "mboxrd",
    gmail = options.provider === "gmail" && mbox;
  const expanded = await expandContainers([...files.values()], options);
  const entries: ArchivePlanEntry[] = [],
    unrecognized: string[] = [...expanded.skipped],
    seen = new Set<string>();
  let unknownFlags = 0,
    gmailUnlabelled = 0;

  async function entry(
    path: string,
    bytes: Uint8Array,
    size: number,
    lastModified: number,
    metadata: string,
    label: string,
    read: () => Promise<Uint8Array>,
  ) {
    cancelled(options.signal);
    const issue =
      size > MAX_IMPORT_MESSAGE_BYTES
        ? ("too_large" as const)
        : size === 0
          ? ("missing_content" as const)
          : null;
    const notes: string[] = [],
      headers = decoder.decode(bytes.subarray(0, 256 * 1024)).split(/\r?\n\r?\n/, 1)[0]!;
    const gmailLabels = gmail ? topHeader(headers, "X-Gmail-Labels") : null;
    let mapping;
    if (gmailLabels !== null) {
      const labels = splitGmailLabels(gmailLabels).map((value) => value.slice(0, 1000));
      const mapped = gmailMapping(labels.slice(0, 1000));
      notes.push(...mapped.notes);
      mapping = mapped;
    } else {
      if (gmail) gmailUnlabelled++;
      const flags = clientFlags(headers);
      if (!flags.known && !issue) unknownFlags++;
      mapping = { ...folderFor(label, mbox, notes), unread: flags.unread, starred: flags.starred };
    }
    const input = importEntryInput.parse({
      sourceKey: await options.hash(encoder.encode(path)),
      filename: path,
      size,
      sha256: issue ? zeroHash : await options.hash(bytes),
      metadata,
      folder: mapping.folder,
      originFolder: mapping.originFolder,
      labels: mapping.labels,
      unread: mapping.unread,
      starred: mapping.starred,
      receivedAt: proposedDate(bytes, { path, size, lastModified, read: async () => bytes }, notes),
    });
    const messageId = topHeader(headers, "Message-ID");
    entries.push({ input, issue, notes, read });
    options.progress?.(entries.length);
    return messageId;
  }

  const ids = new Map<string, { sha256: string; filename: string }>(),
    hashes = new Map<string, string>();
  function dedupe(messageId: string | null) {
    const item = entries.at(-1)!;
    if (item.issue) return;
    const { sha256, filename } = item.input;
    const first = hashes.get(sha256);
    if (first) item.notes.push(`Same message as ${first}; it is imported once.`);
    else hashes.set(sha256, filename);
    if (!messageId || first) return;
    const earlier = ids.get(messageId);
    if (earlier && earlier.sha256 !== sha256)
      item.notes.push(`Shares a Message-ID with ${earlier.filename}, but differs; both are kept.`);
    else if (!earlier) ids.set(messageId, { sha256, filename });
  }

  for (const file of expanded.files) {
    cancelled(options.signal);
    if (seen.has(file.path))
      throw new ApiError(422, "invalid_archive", `${file.path} was selected twice.`);
    seen.add(file.path);
    if (!mbox) {
      if (!/\.eml$/i.test(file.path)) {
        unrecognized.push(file.path);
        continue;
      }
      const bytes =
        file.size > 0 && file.size <= MAX_IMPORT_MESSAGE_BYTES
          ? await file.read(0, file.size)
          : new Uint8Array();
      const parent = file.path.split("/").slice(-2, -1)[0] ?? "Archive";
      dedupe(
        await entry(
          file.path,
          bytes,
          file.size,
          file.lastModified,
          "{}",
          parent.replace(/\.(?:zip|tgz|tar\.gz)$/i, "") || "Archive",
          () => file.read(0, file.size),
        ),
      );
      continue;
    }
    if (!isMboxName(file.path) && !(await sniffMbox(file))) {
      unrecognized.push(file.path);
      continue;
    }
    const label = mailboxLabel(file.path);
    let index = 0;
    try {
      for await (const span of mboxSpans(file, options.signal)) {
        const ordinal = ++index,
          rawSize = span.end - span.start,
          path = `${file.path}/${String(ordinal).padStart(8, "0")}.eml`;
        const read = async () => unquoteMbox(await file.read(span.start, span.end), dialect);
        // One message is in memory at a time; oversized messages are never read.
        const bytes = rawSize <= MAX_IMPORT_MESSAGE_BYTES ? await read() : new Uint8Array();
        dedupe(
          await entry(
            path,
            bytes,
            rawSize <= MAX_IMPORT_MESSAGE_BYTES ? bytes.length : rawSize,
            file.lastModified,
            JSON.stringify({ mbox: { file: file.path, ...span, dialect } }),
            label,
            read,
          ),
        );
      }
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 422 && !index)
        throw new ApiError(
          422,
          caught.code,
          `${file.path} doesn't look like a complete MBOX file. ${caught.message}`,
        );
      throw caught;
    }
  }
  if (!entries.length)
    throw new ApiError(
      422,
      "invalid_archive",
      unrecognized.some((path) => /\.(?:msg|pst|ost|olm)$/i.test(path))
        ? "Outlook .msg, .pst and .olm files can't be read here. Save messages as .eml, or convert a .pst to MBOX first."
        : mbox
          ? "No mailboxes were found. Choose the .mbox files, the export folder or the Takeout file."
          : "No .eml messages were found. Choose the messages or the folder they're in.",
    );
  const warnings: string[] = [];
  const repeats = entries.filter((item) =>
    item.notes.some((note) => note.startsWith("Same message")),
  ).length;
  if (gmail)
    warnings.push(
      "Gmail labels stay with each message as source labels. No categories are created.",
    );
  if (gmailUnlabelled)
    warnings.push(
      `${gmailUnlabelled} messages have no Gmail labels; their folder comes from the file name.`,
    );
  if (unknownFlags)
    warnings.push(`${unknownFlags} messages have no read state in the file; they come in as read.`);
  if (repeats) warnings.push(`${repeats} messages appear more than once; each is imported once.`);
  if (expanded.skipped.length)
    warnings.push(
      `${expanded.skipped.length} files inside the archive can't be read (encrypted or unsupported). They're listed below.`,
    );
  if (unrecognized.some((path) => /\.(?:msg|pst|ost|olm)$/i.test(path)))
    warnings.push(
      "Outlook .msg, .pst and .olm files can't be read here. Save messages as .eml, or convert a .pst to MBOX first.",
    );
  const sorted = unrecognized.sort();
  const metadata = JSON.stringify({
    format: "senlo-import-plan",
    version: 1,
    provider: options.provider,
    mboxDialect: mbox ? dialect : null,
    unrecognizedCount: sorted.length,
    unrecognizedFiles: sorted.slice(0, LISTED_UNRECOGNIZED),
  });
  if (encoder.encode(metadata).length > MAX_IMPORT_METADATA_BYTES)
    throw new ApiError(
      422,
      "invalid_archive",
      "The archive's file list is too long. Choose only the Mail part of the export.",
    );
  return { source: options.source, entries, metadata, warnings, unrecognizedFiles: sorted };
}
