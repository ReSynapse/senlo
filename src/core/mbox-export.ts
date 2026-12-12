/** Standard MBOX export for Apple Mail, Thunderbird and other clients
 * (ADR 0163). It reuses the verified v1 export reads (same admin access,
 * fingerprints and rate limits) and writes stored ZIP volumes holding one
 * mboxrd file per folder. Only one volume's bodies are held at a time. */
import type { ApiClient } from "./api/client.ts";
import { createArchiveApi, type ArchiveWait } from "./api/archive-rate-limit.ts";
import * as c from "./contracts/mail-export.ts";
import type { ArchiveDigest } from "./mail-archive.ts";
import { inventory, storedZip } from "./portable-mail-export.ts";

const MAX_VOLUME_BYTES = 64 * 1024 * 1024;
export const MBOX_FOLDER_FILES = {
  inbox: "Inbox.mbox",
  sent: "Sent.mbox",
  drafts: "Drafts.mbox",
  archive: "Archive.mbox",
  spam: "Spam.mbox",
  trash: "Trash.mbox",
} as const;
const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** asctime(3) in UTC, as mbox separators expect. */
function asctime(iso: string) {
  const date = new Date(iso),
    pad = (value: number) => String(value).padStart(2, "0");
  return `${days[date.getUTCDay()]} ${months[date.getUTCMonth()]} ${String(date.getUTCDate()).padStart(2, " ")} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} ${date.getUTCFullYear()}`;
}
const stateHeader = /^(?:status|x-status|x-mozilla-status2?):/i;
/** Byte-preserving string view: one char per byte (TextDecoder "latin1" is windows-1252). */
function binary(bytes: Uint8Array) {
  let value = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    value += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return value;
}
function bytesOf(value: string) {
  const output = new Uint8Array(value.length);
  for (let index = 0; index < value.length; index++) output[index] = value.charCodeAt(index);
  return output;
}

/** One mboxrd record: separator, current read/star state, then the message
 * with `From ` lines quoted. Other bytes, including line endings, are kept. */
export function mboxRecord(
  eml: Uint8Array,
  state: { from: string; receivedAt: string; unread: boolean; starred: boolean },
) {
  const raw = binary(eml);
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const split = raw.search(/\r?\n\r?\n/),
    headerEnd = split < 0 ? raw.length : split;
  // Replace stale client state headers (and their folded lines) at the top level only.
  const headers: string[] = [];
  let dropping = false;
  for (const line of raw.slice(0, headerEnd).split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && headers.length) {
      if (!dropping) headers[headers.length - 1] += `${eol}${line}`;
      continue;
    }
    dropping = stateHeader.test(line);
    if (!dropping) headers.push(line);
  }
  const status = [
    `Status: ${state.unread ? "O" : "RO"}`,
    ...(state.starred ? ["X-Status: F"] : []),
  ];
  let body = [...status, ...headers.filter(Boolean)].join(eol) + raw.slice(headerEnd);
  if (!body.endsWith("\n")) body += eol;
  const sender = /^[^\s<>@]+@[^\s<>@]+$/.test(state.from) ? state.from : "MAILER-DAEMON";
  const quoted = body.replace(/^(>*From )/gm, ">$1");
  const record = `From ${sender} ${asctime(state.receivedAt)}${eol}${quoted}${eol}`;
  return bytesOf(record);
}

export interface MboxVolume {
  filename: string;
  bytes: Uint8Array;
  index: number;
  finalVolume: boolean;
  count: number;
}

export async function createMboxExport(
  rawApi: ApiClient,
  options: {
    mailboxId: string;
    hash: ArchiveDigest;
    signal?: AbortSignal;
    progress?: (text: string) => void;
    wait?: ArchiveWait;
    volumeBytes?: number;
  },
) {
  const api = createArchiveApi(rawApi, {
    signal: options.signal,
    progress: options.progress,
    wait: options.wait,
  });
  const { signal, hash } = options;
  const limit = Math.max(1, Math.min(options.volumeBytes ?? MAX_VOLUME_BYTES, MAX_VOLUME_BYTES));
  const active = () => {
    if (signal?.aborted)
      throw new Error("Export stopped. Files saved so far are only part of the mailbox.");
  };
  const start = await inventory(api, options.mailboxId, signal);
  const base = start.mailbox.address.replace(/[^a-z0-9._-]+/gi, "-");
  let next = 0,
    pending: { folder: keyof typeof MBOX_FOLDER_FILES; bytes: Uint8Array } | null = null,
    volumes = 0,
    exported = 0,
    locked = false,
    failed = false;
  async function read(entry: c.ExportInventoryEntry) {
    const args = { params: { id: entry.id }, query: { fingerprint: entry.fingerprint }, signal };
    const described = await api.call(c.describeExportMessage, args);
    active();
    if (described.fingerprint !== entry.fingerprint || described.message.id !== entry.id)
      throw new Error("The mailbox changed during export. Start a fresh export.");
    const eml = await api.call(c.downloadExportMessage, args);
    active();
    if (eml.length !== described.eml.size || (await hash(eml)) !== described.eml.sha256)
      throw new Error("A downloaded message failed its integrity check. Start a fresh export.");
    return {
      folder: described.message.folder,
      bytes: mboxRecord(eml, {
        from: described.message.from,
        receivedAt: described.message.receivedAt,
        unread: described.message.unread,
        starred: described.message.starred,
      }),
    };
  }
  return {
    totalCount: start.totalCount,
    async nextVolume(): Promise<MboxVolume | null> {
      if (failed) throw new Error("This export failed. Start a fresh export.");
      if (locked) throw new Error("Save the current file before preparing another.");
      locked = true;
      try {
        const folders = new Map<keyof typeof MBOX_FOLDER_FILES, Uint8Array[]>();
        let bytes = 0,
          count = 0;
        for (;;) {
          active();
          if (!pending && next < start.entries.length) {
            options.progress?.(`Reading message ${next + 1} of ${start.totalCount}…`);
            pending = await read(start.entries[next++]!);
          }
          if (!pending) break;
          if (count && bytes + pending.bytes.length > limit) break;
          const list = folders.get(pending.folder) ?? [];
          list.push(pending.bytes);
          folders.set(pending.folder, list);
          bytes += pending.bytes.length;
          count++;
          pending = null;
        }
        if (!count) return null;
        const files = (Object.keys(MBOX_FOLDER_FILES) as (keyof typeof MBOX_FOLDER_FILES)[])
          .filter((folder) => folders.has(folder))
          .map((folder) => {
            const parts = folders.get(folder)!,
              joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
            let offset = 0;
            for (const part of parts) {
              joined.set(part, offset);
              offset += part.length;
            }
            return { path: MBOX_FOLDER_FILES[folder], bytes: joined };
          });
        const index = ++volumes,
          finalVolume = next === start.entries.length && !pending;
        exported += count;
        active();
        return {
          filename: `${base}-mbox-${String(index).padStart(4, "0")}.zip`,
          bytes: storedZip(files),
          index,
          finalVolume,
          count,
        };
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        locked = false;
      }
    },
    /** Re-reads the inventory so a concurrent change cannot pass as complete. */
    async verify() {
      if (failed) throw new Error("This export failed. Start a fresh export.");
      if (next !== start.entries.length || pending || locked)
        throw new Error("Save every file before checking the export.");
      options.progress?.("Checking the mailbox didn't change…");
      const end = await inventory(api, options.mailboxId, signal);
      active();
      if (JSON.stringify(start) !== JSON.stringify(end))
        throw new Error(
          "The mailbox changed during export. Keep these files apart and start a fresh export.",
        );
      return { totalCount: start.totalCount, exported, volumes };
    },
  };
}
