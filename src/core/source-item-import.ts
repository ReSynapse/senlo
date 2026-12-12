/** Explicit source-item retention after raw-file proof; no message publication. */
import { ApiError, type ApiClient } from "./api/client.ts";
import type { SourceArchivePlan } from "./mail-source-plan.ts";
import { SOURCE_PLAN_LIMITS } from "./mail-source-record.ts";
import { ARCHIVE_CHUNK_BYTES, archiveSha256 } from "./archive-hash.ts";
import { encodeArchiveMetadata } from "./archive-metadata.ts";
import { readSourceImport, sourceImportRoot } from "./contracts/mail-source-import.ts";
import * as c from "./contracts/mail-source-items.ts";
const fingerprint = (value: unknown) => archiveSha256(encodeArchiveMetadata(value, 16384));
function refused(): never {
  throw new ApiError(
    409,
    "source_items_resume_required",
    "Source item progress was not confirmed. Review and explicitly resume the same journal.",
  );
}
export async function stageSourceItems(
  api: ApiClient,
  options: {
    plan: SourceArchivePlan;
    jobId: string;
    signal?: AbortSignal;
    progress?: (message: string) => void;
  },
) {
  const { plan, jobId, signal, progress } = options,
    root = sourceImportRoot.parse(plan.summary),
    expected = fingerprint(root);
  function current() {
    if (signal?.aborted)
      throw Object.assign(
        new Error(
          "Source item retention stopped. The journal remains available for explicit resume.",
        ),
        { name: "AbortError" },
      );
    if (fingerprint(plan.summary) !== expected) refused();
  }
  current();
  const { job } = await api.call(readSourceImport, { params: { id: jobId }, signal });
  current();
  if (job.id !== jobId || job.state !== "source_verified" || fingerprint(job.root) !== expected)
    refused();
  if (job.items.state === "verified") return { items: job.items };
  for (let ordinal = 0; ordinal < root.totalCount; ordinal++) {
    current();
    const record = await plan.entry(ordinal);
    current();
    const bytes = encodeArchiveMetadata(record, SOURCE_PLAN_LIMITS.recordBytes),
      chunks = [];
    for (let offset = 0; offset < bytes.length; offset += ARCHIVE_CHUNK_BYTES) {
      const part = bytes.subarray(offset, offset + ARCHIVE_CHUNK_BYTES);
      chunks.push({ size: part.length, sha256: archiveSha256(part) });
    }
    const declaration = c.sourceItemInput.parse({
        ordinal,
        sourceKey: record.sourceKey,
        size: bytes.length,
        sha256: archiveSha256(bytes),
        chunks,
      }),
      identity = fingerprint(declaration);
    let { item } = await api.call(c.registerSourceItem, {
      params: { id: jobId },
      body: declaration,
      signal,
    });
    const itemId = item.id;
    function check() {
      current();
      const {
        id,
        state: _state,
        receivedChunks: _receivedChunks,
        preview: _preview,
        ...saved
      } = item;
      if (id !== itemId || fingerprint(saved) !== identity) refused();
    }
    check();
    if (item.state !== "verified") {
      for (let chunk = 0; chunk < chunks.length; chunk++) {
        current();
        if (item.receivedChunks.includes(chunk)) continue;
        ({ item } = await api.call(c.uploadSourceItemChunk, {
          params: { id: jobId, itemId, chunk },
          body: new Uint8Array(
            bytes.subarray(chunk * ARCHIVE_CHUNK_BYTES, (chunk + 1) * ARCHIVE_CHUNK_BYTES),
          ),
          signal,
        }));
        check();
        if (!item.receivedChunks.includes(chunk)) refused();
      }
      ({ item } = await api.call(c.verifySourceItem, { params: { id: jobId, itemId }, signal }));
      check();
      if (item.state !== "verified") refused();
    }
    if (item.preview?.issue !== record.issue || item.preview.receivedAt !== record.receivedAt)
      refused();
    progress?.("Retained source item " + (ordinal + 1) + " of " + root.totalCount + "…");
  }
  let items = job.items;
  for (
    let request = 0;
    items.state !== "verified" && request < Math.ceil(root.totalCount / 5) + 1;
    request++
  ) {
    current();
    const previous = items.verifiedCount;
    ({ items } = await api.call(c.verifySourceItems, { params: { id: jobId }, signal }));
    current();
    if (
      items.verifiedCount > root.totalCount ||
      items.readyCount > root.readyCount ||
      items.rejectedCount > root.rejectedCount ||
      (items.state !== "verified" && items.verifiedCount <= previous)
    )
      refused();
  }
  if (
    items.state !== "verified" ||
    items.verifiedCount !== root.totalCount ||
    items.readyCount !== root.readyCount ||
    items.rejectedCount !== root.rejectedCount
  )
    refused();
  return { items };
}
