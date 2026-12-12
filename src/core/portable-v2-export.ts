/** Bounded API source for the v2 writer. No mailbox-wide inventory, descriptor
 * map, file map or source-text buffer is retained in JavaScript. */
import type { ApiClient } from "./api/client.ts";
import type { ArchiveStoreFactory } from "./archive-store.ts";
import { ArchiveSha256, archiveSha256 } from "./archive-hash.ts";
import { decodeArchiveMetadata } from "./archive-metadata.ts";
import {
  listMailboxExportV2,
  describeExportV2,
  listExportFilesV2,
  readExportContentV2,
  readExportFileV2,
  exportV2Snapshot,
  exportV2FilesPage,
  EXPORT_V2_FILE_PAGE_BYTES,
} from "./contracts/mail-export-v2.ts";
import {
  PORTABLE_V2_LIMITS,
  type ArchiveV2Root,
  type ArchiveV2Descriptor,
} from "./contracts/mail-archive-v2.ts";
import {
  createArchiveV2Writer,
  type ArchiveV2ByteSource,
  type ArchiveV2SourceMessage,
} from "./portable-v2-writer.ts";
import { ArchiveV2InventoryHash } from "./portable-v2-state.ts";
import { decodeV2Evidence, prepareArchiveV2MetadataParts } from "./portable-v2-metadata.ts";
import { createReconstructedMail } from "./reconstructed-mail.ts";

function invalid(): never {
  throw new Error(
    "Export source changed or exceeded its bounds. No complete archive was produced.",
  );
}
export async function createPortableV2Export(
  api: ApiClient,
  options: {
    mailboxId: string;
    exportId: string;
    createdAt: string;
    store: ArchiveStoreFactory;
    signal?: AbortSignal;
    volumeBytes?: number;
    progress?: (message: string) => void;
  },
) {
  const first = await api.call(listMailboxExportV2, {
    params: { id: options.mailboxId },
    query: {},
    signal: options.signal,
  });
  if (first.totalCount === null) invalid();
  const totalCount = first.totalCount,
    box = first.mailbox,
    identity = (mailbox: ArchiveV2Root["mailbox"]) =>
      mailbox.id === box.id && mailbox.address === box.address && mailbox.name === box.name;
  if (box.id !== options.mailboxId) invalid();
  async function* pages(initial = first) {
    let page = initial,
      read = 0;
    for (;;) {
      if (
        !identity(page.mailbox) ||
        (read === 0 ? page.totalCount !== totalCount : page.totalCount !== null)
      )
        invalid();
      for (const entry of page.entries) {
        if (++read > totalCount) invalid();
        yield entry;
      }
      if (page.nextCursor === null) break;
      if (page.entries.length === 0 || page.nextCursor !== page.entries.at(-1)!.readId) invalid();
      page = await api.call(listMailboxExportV2, {
        params: { id: box.id },
        query: { cursor: page.nextCursor },
        signal: options.signal,
      });
    }
    if (read !== totalCount) invalid();
  }
  async function* messages(): AsyncGenerator<ArchiveV2SourceMessage> {
    let count = 0;
    for await (const entry of pages()) {
      count++;
      options.progress?.(`Reading message ${count} of ${totalCount}…`);
      const request = {
          params: { id: entry.readId },
          query: { fingerprint: entry.fingerprint },
          signal: options.signal,
        },
        raw = await api.call(describeExportV2, request),
        snapshot = exportV2Snapshot.parse(
          decodeArchiveMetadata(raw, PORTABLE_V2_LIMITS.descriptorBytes),
        );
      if (
        snapshot.fingerprint !== entry.fingerprint ||
        snapshot.message.id !== entry.id ||
        snapshot.message.mailboxId !== box.id
      )
        invalid();
      const files: ArchiveV2Descriptor["attachments"] = [],
        readIds = new Map<string, string>();
      let cursor: string | undefined;
      do {
        const raw = await api.call(listExportFilesV2, {
            ...request,
            query: { ...request.query, cursor },
          }),
          page = exportV2FilesPage.parse(decodeArchiveMetadata(raw, EXPORT_V2_FILE_PAGE_BYTES));
        for (const item of page.files) {
          const { readId, ...metadata } = item;
          if (files.length >= snapshot.attachments || readIds.has(metadata.id)) invalid();
          readIds.set(metadata.id, readId);
          files.push(metadata);
        }
        if (
          page.nextCursor !== null &&
          (page.files.length === 0 ||
            page.nextCursor === cursor ||
            page.nextCursor !== page.files.at(-1)!.readId)
        )
          invalid();
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      if (files.length !== snapshot.attachments) invalid();
      const readFile = async (id: string, start: number, end: number) => {
        const readId = readIds.get(id);
        if (!readId) invalid();
        const bytes = await api.call(readExportFileV2, {
          ...request,
          params: { id: entry.readId, attachmentId: readId },
          query: { ...request.query, start, end },
        });
        if (bytes.length !== end - start) invalid();
        return bytes;
      };
      function source(
        role: "mime" | "evidence" | "source-metadata",
        size: number,
        sha256: string,
      ): ArchiveV2ByteSource {
        return {
          role,
          id: null,
          size,
          sha256,
          async read(start, end) {
            const bytes = await api.call(readExportContentV2, {
              ...request,
              params: { id: entry.readId, role },
              query: { ...request.query, start, end },
            });
            if (bytes.length !== end - start) invalid();
            return bytes;
          },
        };
      }
      let eml = snapshot.eml,
        mime: ArchiveV2ByteSource;
      if (eml) mime = source("mime", eml.size, eml.sha256);
      else {
        const reconstructed = createReconstructedMail({
            message: snapshot.message,
            attachments: files,
            readAttachment: readFile,
            signal: options.signal,
          }),
          hash = new ArchiveSha256();
        try {
          for (let start = 0; start < reconstructed.size; start += PORTABLE_V2_LIMITS.chunkBytes)
            hash.update(
              await reconstructed.read(
                start,
                Math.min(start + PORTABLE_V2_LIMITS.chunkBytes, reconstructed.size),
              ),
            );
          eml = { kind: "reconstructed", size: reconstructed.size, sha256: hash.digest() };
        } finally {
          hash.destroy();
        }
        mime = {
          role: "mime",
          id: null,
          size: eml.size,
          sha256: eml.sha256,
          read: reconstructed.read,
        };
      }
      let evidence = null,
        metadata = null;
      if (snapshot.sourceEvidence) {
        const declaration = snapshot.sourceEvidence,
          body = new Uint8Array(declaration.size),
          object = source("evidence", declaration.size, declaration.sha256);
        for (let start = 0; start < body.length; start += PORTABLE_V2_LIMITS.chunkBytes)
          body.set(
            await object.read(start, Math.min(start + PORTABLE_V2_LIMITS.chunkBytes, body.length)),
            start,
          );
        if (archiveSha256(body) !== declaration.sha256) invalid();
        evidence = decodeV2Evidence(body);
        metadata = source("source-metadata", evidence.metadata.size, evidence.metadata.sha256);
      }
      const prepared = prepareArchiveV2MetadataParts(
        {
          fingerprint: entry.fingerprint,
          message: snapshot.message,
          category: snapshot.category,
          historicalReply: snapshot.historicalReply,
          eml,
          attachments: files,
        },
        evidence,
        metadata,
      );
      async function* objects(): AsyncGenerator<ArchiveV2ByteSource> {
        yield* prepared.beforeMime();
        yield mime;
        for (const [index, file] of files.entries()) {
          yield prepared.attachment(index);
          yield {
            role: "attachment",
            id: file.id,
            size: file.size,
            sha256: file.sha256,
            read: (start, end) => readFile(file.id, start, end),
          };
        }
      }
      yield { id: entry.id, fingerprint: entry.fingerprint, objects: objects() };
    }
  }
  return createArchiveV2Writer({
    ...options,
    mailbox: box,
    totalCount,
    messages: messages(),
    verifyInventory: async (saved) => {
      options.progress?.("Rechecking the complete mailbox inventory…");
      const hash = new ArchiveV2InventoryHash(),
        initial = await api.call(listMailboxExportV2, {
          params: { id: box.id },
          query: {},
          signal: options.signal,
        });
      for await (const entry of pages(initial)) hash.add(entry.id, entry.fingerprint);
      if (saved.totalCount !== totalCount || saved.inventorySha256 !== hash.digest()) invalid();
    },
  });
}
