/** Explicit private source staging. This completes source-file proof only;
 * publication and source-item reconciliation remain separate operations. */
import type { ApiClient } from "./api/client.ts";
import { ApiError } from "./api/client.ts";
import type { SourceArchivePlan } from "./mail-source-plan.ts";
import * as c from "./contracts/mail-source-import.ts";
import { encodeArchiveMetadata } from "./archive-metadata.ts";
import { archiveSha256 } from "./archive-hash.ts";
import { encodeSourceFileBatch } from "./source-file-batch.ts";
import {
  sourceFolderMapping,
  sourceFolderMappingHash,
  type SourceFolderMapping,
} from "./source-folder-mapping.ts";
import type { z } from "zod";
function refused(): never {
  throw new ApiError(
    409,
    "source_resume_required",
    "Source progress was not confirmed. Review and resume the same journal.",
  );
}
const fingerprint = (value: unknown) => archiveSha256(encodeArchiveMetadata(value, 16384));
export async function stageSourceEvidence(
  api: ApiClient,
  options: {
    plan: SourceArchivePlan;
    jobId: string;
    mailboxId: string;
    name: string;
    folderMapping?: SourceFolderMapping;
    signal?: AbortSignal;
    progress?: (message: string) => void;
  },
) {
  const { plan, signal, jobId, mailboxId, name, progress } = options;
  const root = c.sourceImportRoot.parse(plan.summary),
    expected = fingerprint(root),
    mapping =
      options.folderMapping === undefined
        ? undefined
        : sourceFolderMapping.parse(options.folderMapping),
    mappingHash = sourceFolderMappingHash(mapping);
  function current() {
    if (signal?.aborted)
      throw Object.assign(
        new Error("Source staging stopped. Its journal remains available for explicit resume."),
        { name: "AbortError" },
      );
    if (
      fingerprint(plan.summary) !== expected ||
      sourceFolderMappingHash(options.folderMapping) !== mappingHash
    )
      refused();
  }
  current();
  let { job } = await api.call(c.createSourceImport, {
    body: {
      id: jobId,
      mailboxId: mailboxId,
      name: name,
      format: "senlo-source-import-v2",
      root,
      folderMapping: mapping,
    },
    signal: signal,
  });
  current();
  const receipt = () => {
    if (
      job.id !== jobId ||
      job.mailboxId !== mailboxId ||
      fingerprint(job.root) !== expected ||
      sourceFolderMappingHash(job.folderMapping) !== mappingHash
    )
      refused();
  };
  receipt();
  if (job.state === "source_verified") return { job };
  let cursor: string | undefined,
    ordinal = 0;
  do {
    current();
    const page = await plan.sourceFiles(cursor, c.SOURCE_IMPORT_LIMITS.page);
    current();
    const small = page.files.flatMap((original, index) =>
        original.size <= c.SOURCE_FILE_BATCH_LIMITS.fileBytes
          ? [
              {
                original,
                declaration: {
                  ordinal: ordinal + index,
                  path: original.path,
                  size: original.size,
                  sha256: original.sha256,
                  lastModified: original.lastModified,
                },
              },
            ]
          : [],
      ),
      cached = new Map<number, z.output<typeof c.sourceFileReceipt>>();
    if (small.length) {
      const { files } = await api.call(c.batchSourceFiles, {
        params: { id: job.id },
        signal,
        body: encodeSourceFileBatch({
          mode: "inspect",
          files: small.map((item) => item.declaration),
          bytes: [],
        }),
      });
      current();
      function check(file: z.output<typeof c.sourceFileReceipt>, index: number) {
        const declaration = small[index]!.declaration;
        if (
          file.ordinal !== declaration.ordinal ||
          file.path !== declaration.path ||
          file.size !== declaration.size ||
          file.sha256 !== declaration.sha256 ||
          file.lastModified !== declaration.lastModified ||
          file.chunks !== small[index]!.original.chunks ||
          file.state === "failed"
        )
          refused();
      }
      if (files.length !== small.length) refused();
      const pending: number[] = [];
      for (let index = 0; index < small.length; index++) {
        const file = files[index];
        if (file) check(file, index);
        if (file?.state === "verified") cached.set(file.ordinal, file);
        else pending.push(index);
      }
      if (pending.length) {
        const bytes: Uint8Array[] = [];
        for (const index of pending) {
          current();
          const { original } = small[index]!;
          bytes.push(
            original.size ? await plan.sourceFileChunk(original.path, 0) : new Uint8Array(),
          );
          current();
        }
        const result = await api.call(c.batchSourceFiles, {
          params: { id: job.id },
          signal,
          body: encodeSourceFileBatch({
            mode: "stage",
            files: pending.map((index) => small[index]!.declaration),
            bytes,
          }),
        });
        current();
        if (result.files.length !== pending.length) refused();
        for (let i = 0; i < pending.length; i++) {
          const index = pending[i]!,
            file = result.files[i],
            before = files[index];
          if (!file || file.state !== "verified" || (before && before.id !== file.id)) refused();
          check(file, index);
          cached.set(file.ordinal, file);
        }
      }
    }
    for (const original of page.files) {
      current();
      let file =
        cached.get(ordinal) ??
        (
          await api.call(c.registerSourceFile, {
            params: { id: job.id },
            body: {
              ordinal,
              path: original.path,
              size: original.size,
              sha256: original.sha256,
              lastModified: original.lastModified,
            },
            signal: signal,
          })
        ).file;
      current();
      const fileId = file.id;
      function fileReceipt() {
        if (
          file.id !== fileId ||
          file.ordinal !== ordinal ||
          file.path !== original.path ||
          file.sha256 !== original.sha256 ||
          file.size !== original.size ||
          file.lastModified !== original.lastModified ||
          file.chunks !== original.chunks
        )
          refused();
      }
      fileReceipt();
      progress?.("Retaining source file " + (ordinal + 1) + " of " + root.sourceFileCount + "…");
      if (file.state !== "verified") {
        if (file.state === "failed") refused();
        const params = { id: job.id, fileId: file.id };
        for (let index = 0; index < Math.ceil(file.chunks / 32); index++) {
          current();
          const declaration = await plan.sourceFilePart(original.path, index);
          current();
          let { part } = await api.call(c.reserveSourcePart, {
            params,
            body: declaration,
            signal: signal,
          });
          const partId = part.id;
          function partReceipt() {
            if (
              part.id !== partId ||
              fingerprint({ index: part.index, chunks: part.chunks }) !== fingerprint(declaration)
            )
              refused();
          }
          partReceipt();
          for (let chunk = 0; chunk < declaration.chunks.length; chunk++) {
            current();
            if (part.receivedChunks.includes(chunk)) continue;
            const bytes = await plan.sourceFileChunk(original.path, index * 32 + chunk);
            current();
            ({ part } = await api.call(c.uploadSourceChunk, {
              params: { ...params, part: index, chunk },
              body: new Uint8Array(bytes),
              signal: signal,
            }));
            current();
            partReceipt();
            if (!part.receivedChunks.includes(chunk)) refused();
          }
        }
        for (
          let request = 0;
          file.state !== "verified" &&
          request < Math.ceil(file.chunks / c.SOURCE_IMPORT_LIMITS.verificationChunks) + 1;
          request++
        ) {
          current();
          fileReceipt();
          const previous = file.verifiedChunks;
          ({ file } = await api.call(c.verifySourceFile, { params, signal: signal }));
          current();
          fileReceipt();
          if (
            file.state === "failed" ||
            (file.state !== "verified" && file.verifiedChunks <= previous)
          )
            refused();
        }
        if (file.state !== "verified") refused();
      }
      ordinal++;
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  if (ordinal !== root.sourceFileCount) refused();
  for (
    let request = 0;
    job.state !== "source_verified" &&
    request < Math.ceil(root.sourceFileCount / c.SOURCE_IMPORT_LIMITS.page) + 1;
    request++
  ) {
    current();
    const previous = job.verifiedFiles;
    ({ job } = await api.call(c.verifySourceImport, {
      params: { id: job.id },
      signal: signal,
    }));
    current();
    receipt();
    if (job.state !== "source_verified" && job.verifiedFiles <= previous) refused();
  }
  if (job.state !== "source_verified") refused();
  return { job };
}
