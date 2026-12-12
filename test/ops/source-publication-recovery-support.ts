/** Synthetic rehearsal construction through actual owned services. This helper
 * runs only before source freeze; capture/restore never execute publications. */
import assert from "node:assert/strict";
import { archiveSha256, ARCHIVE_CHUNK_BYTES } from "../../src/core/archive-hash.ts";
import { encodeArchiveMetadata } from "../../src/core/archive-metadata.ts";
import { normalizeSourceMime } from "../../src/core/mail-source-mime.ts";
import { sourceSnapshotInput } from "../../src/core/source-publication-snapshot.ts";
import { prepareArchiveV2Metadata } from "../../src/core/portable-v2-metadata.ts";
import type { ArchiveV2ByteSource } from "../../src/core/portable-v2-writer.ts";
import type { ImportObjectRole } from "../../src/core/contracts/mail-import-v2.ts";
import { readRetainedSourceItem } from "../../src/worker/mail-source-items.ts";
import {
  readMappingSourceFile,
  readMappingSourceRange,
} from "../../src/worker/import-mapping-source-proof.ts";
import { openPreparedSourceMappingExecution } from "../../src/worker/source-mapping-execution.ts";
import {
  registerMappedSourcePublication,
  verifyMappedSourcePublicationMetadata,
  verifyMappedSourcePublicationSnapshot,
  completeMappedSourcePublication,
} from "../../src/worker/mail-source-publication.ts";
import {
  reserveObject,
  uploadObjectChunk,
  sealObject,
} from "../../src/worker/mail-import-objects.ts";
import { publishSnapshot } from "../../src/worker/mail-import-publication.ts";
import type { AppBindings } from "../../src/worker/env.ts";

/** Publish one small original MIME fixture without replacing any server proof.
 * All descriptors, object receipts, source checks and final writes are real. */
export async function publishPreparedRecoveryFixtureItem(
  env: AppBindings,
  organizationId: string,
  publicationId: string,
  sourceItemId: string,
  options: { finish?: boolean } = {},
) {
  const prepared = await openPreparedSourceMappingExecution(
      env,
      organizationId,
      publicationId,
      sourceItemId,
    ),
    binding = prepared.binding,
    retained = await readRetainedSourceItem(
      env,
      organizationId,
      binding.sourceJournalId,
      sourceItemId,
    ),
    record = retained.record,
    source = prepared.source.root.source;
  assert.ok(record.source && record.mime && record.normalized && retained.item.sourceFileId);
  assert.equal(record.source.dialect, null, "This separate fixture uses exact original EML bytes.");
  const evidence = await readMappingSourceFile(
    env,
    organizationId,
    binding.sourceJournalId,
    { kind: "source-v2", rootSha256: binding.sourceRootSha256 },
    retained.item.sourceFileId,
  );
  assert.equal(record.source.start, 0);
  assert.equal(record.source.end, evidence.file.size);
  assert.ok(
    record.mime.size <= 128 * 1024,
    "One small synthetic message is sufficient for this recovery rehearsal.",
  );
  const mime = await readMappingSourceRange(env, organizationId, evidence, 0, evidence.file.size);
  assert.equal(mime.length, record.mime.size);
  assert.equal(archiveSha256(mime), record.mime.sha256);
  const normalized = await normalizeSourceMime({
    size: mime.length,
    sha256: record.mime.sha256,
    async chunk(index) {
      assert.equal(index, 0);
      return mime.slice();
    },
  });
  try {
    const normal = normalized.metadata,
      normalBytes = encodeArchiveMetadata(normal, 8 * 1024 * 1024);
    assert.equal(normalBytes.length, record.normalized.size);
    assert.equal(archiveSha256(normalBytes), record.normalized.sha256);
    let metadataText = record.generatedMetadata ?? "{}";
    if (record.metadata) {
      assert.ok(retained.item.metadataFileId);
      const metadataFile = await readMappingSourceFile(
        env,
        organizationId,
        binding.sourceJournalId,
        { kind: "source-v2", rootSha256: binding.sourceRootSha256 },
        retained.item.metadataFileId,
      );
      assert.ok(metadataFile.file.size <= 128 * 1024);
      const bytes = await readMappingSourceRange(
        env,
        organizationId,
        metadataFile,
        0,
        metadataFile.file.size,
      );
      assert.equal(archiveSha256(bytes), record.metadata.sha256);
      metadataText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      assert.equal(archiveSha256(new TextEncoder().encode(metadataText)), record.metadata.sha256);
    }
    const projection = prepared.projection,
      base = sourceSnapshotInput(
        record,
        normal,
        binding.mailboxId,
        source,
        retained.item.sha256,
        projection.originalSpam,
      ),
      target = projection.category,
      snapshot = prepareArchiveV2Metadata(
        {
          ...base,
          message: { ...base.message, ...projection.state },
          category: target
            ? {
                id: target.id,
                name: target.name,
                description: target.description,
                color: target.color,
              }
            : null,
        },
        {
          source,
          sourceKey: record.sourceKey,
          metadata: metadataText,
          labels: record.labels,
          sha256: record.mime.sha256,
          size: record.mime.size,
        },
      ),
      packets = [...snapshot.beforeMime()],
      descriptor = packets.find((packet) => packet.role === "descriptor");
    assert.ok(descriptor);
    let logicalBytes = record.mime.size + packets.reduce((sum, packet) => sum + packet.size, 0);
    for (let index = 0; index < normal.attachments.length; index++)
      logicalBytes += snapshot.attachment(index).size + normal.attachments[index]!.size;
    let entry = await registerMappedSourcePublication(
      env,
      organizationId,
      publicationId,
      sourceItemId,
      {
        logicalBytes,
        descriptor: { size: descriptor.size, sha256: descriptor.sha256 },
        executionRevision: prepared.execution.revision,
        projectionSha256: prepared.projectionSha256,
      },
    );
    const stage = async (
      packet: Omit<ArchiveV2ByteSource, "role"> & { role: ImportObjectRole },
    ) => {
      const chunks = [];
      for (let start = 0; start < packet.size; start += ARCHIVE_CHUNK_BYTES) {
        const bytes = await packet.read(start, Math.min(packet.size, start + ARCHIVE_CHUNK_BYTES));
        chunks.push({ size: bytes.length, sha256: archiveSha256(bytes) });
      }
      let object = await reserveObject(env, organizationId, publicationId, entry.id, {
        role: packet.role,
        sourceId: packet.id,
        size: packet.size,
        sha256: packet.sha256,
        chunks,
      });
      if (object.state !== "ready") {
        for (let index = 1; index <= chunks.length; index++) {
          if (object.receivedChunks.includes(index)) continue;
          object = await uploadObjectChunk(
            env,
            organizationId,
            publicationId,
            entry.id,
            object.id,
            index,
            await packet.read(
              (index - 1) * ARCHIVE_CHUNK_BYTES,
              Math.min(packet.size, index * ARCHIVE_CHUNK_BYTES),
            ),
          );
        }
        object = await sealObject(env, organizationId, publicationId, entry.id, object.id);
      }
      assert.equal(object.state, "ready");
    };
    await stage({
      role: "source-normalized",
      id: null,
      size: normalBytes.length,
      sha256: archiveSha256(normalBytes),
      async read(start, end) {
        return normalBytes.slice(start, end);
      },
    });
    for (const packet of packets) await stage(packet);
    entry = await verifyMappedSourcePublicationMetadata(
      env,
      organizationId,
      publicationId,
      entry.id,
    );
    assert.equal(entry.metadataVerified, true);
    entry = await verifyMappedSourcePublicationSnapshot(
      env,
      organizationId,
      publicationId,
      entry.id,
    );
    assert.equal(entry.snapshotVerified, true);
    await stage({
      role: "mime",
      id: null,
      size: mime.length,
      sha256: record.mime.sha256,
      async read(start, end) {
        return mime.slice(start, end);
      },
    });
    for (const [index, file] of normal.attachments.entries()) {
      await stage(snapshot.attachment(index));
      await stage({
        role: "attachment",
        id: file.id,
        size: file.size,
        sha256: file.sha256,
        async read(start, end) {
          const bytes = normalized.fileChunk(index, Math.floor(start / ARCHIVE_CHUNK_BYTES));
          assert.equal(bytes.length, end - start);
          return bytes;
        },
      });
    }
    let result = await publishSnapshot(env, organizationId, publicationId, entry.id),
      steps = 1;
    while (result.state === "preparing") {
      assert.ok(steps++ < 100);
      result = await publishSnapshot(env, organizationId, publicationId, entry.id);
    }
    assert.ok(result.state === "imported" || result.state === "duplicate");
    assert.ok(result.mailId);
    const finished = options.finish
      ? await completeMappedSourcePublication(env, organizationId, publicationId)
      : null;
    if (finished) {
      assert.equal(finished.publication.state, "complete");
      assert.equal(finished.publication.reconciled, true);
    }
    return {
      entryId: entry.id,
      mailId: result.mailId,
      state: result.state,
      logicalBytes,
      finished,
    };
  } finally {
    normalized.dispose();
  }
}
