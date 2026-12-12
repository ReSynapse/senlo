/** Canonical retained archive evidence. Provider metadata stays opaque; reads
 * verify bounded object bytes and never infer provider authority or unwrap JSON. */
import { HTTPException } from "hono/http-exception";
import { ArchiveSha256 } from "../core/archive-hash.ts";
import { PORTABLE_V2_LIMITS } from "../core/contracts/mail-archive-v2.ts";
import { preservedOriginalSchema } from "../core/contracts/mail-export.ts";
import {
  decodeV2Descriptor,
  decodeV2Evidence,
  evidenceFromParts,
} from "../core/portable-v2-metadata.ts";
import { fileBucket } from "./attachments.ts";
import type { mailOriginal } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";

type Original = typeof mailOriginal.$inferSelect;
const unavailable = () =>
  new HTTPException(503, {
    message:
      "Retained archive evidence could not be verified. Restore its exact bytes before continuing.",
  });
export async function archiveEvidenceBytes(
  env: AppBindings,
  key: string | null,
  size: number | null,
  sha256: string | null,
  maximum: number,
) {
  if (
    !key ||
    size === null ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > maximum ||
    !sha256 ||
    !/^[a-f0-9]{64}$/.test(sha256)
  )
    throw unavailable();
  const bucket = fileBucket(env),
    head = await bucket.head(key);
  if (!head || head.size !== size) throw unavailable();
  const bytes = new Uint8Array(size),
    hash = new ArchiveSha256();
  try {
    for (let offset = 0; offset < size; offset += PORTABLE_V2_LIMITS.chunkBytes) {
      const length = Math.min(PORTABLE_V2_LIMITS.chunkBytes, size - offset),
        object = await bucket.get(key, {
          range: { offset, length },
          onlyIf: { etagMatches: head.etag },
        });
      if (
        !object ||
        typeof (object as R2ObjectBody).arrayBuffer !== "function" ||
        object.version !== head.version
      )
        throw unavailable();
      const part = new Uint8Array(await (object as R2ObjectBody).arrayBuffer());
      if (part.length !== length) throw unavailable();
      hash.update(part);
      bytes.set(part, offset);
    }
    const final = await bucket.head(key);
    if (
      !final ||
      final.version !== head.version ||
      final.etag !== head.etag ||
      final.size !== size ||
      hash.digest() !== sha256
    )
      throw unavailable();
    return bytes;
  } catch {
    throw unavailable();
  } finally {
    hash.destroy();
  }
}
export async function retainedArchiveSnapshot(env: AppBindings, original: Original) {
  if (original.evidenceEncoding !== "typed-tree-v1") throw unavailable();
  try {
    const snapshot = decodeV2Descriptor(
      await archiveEvidenceBytes(
        env,
        original.snapshotObjectKey,
        original.snapshotSize,
        original.snapshotSha256,
        PORTABLE_V2_LIMITS.descriptorBytes,
      ),
    );
    if (
      snapshot.message.id !== original.copyKey ||
      snapshot.eml.sha256 !== original.sha256 ||
      snapshot.eml.size !== original.size ||
      snapshot.eml.kind !== original.mimeKind
    )
      throw unavailable();
    return snapshot;
  } catch {
    throw unavailable();
  }
}
export async function retainedSourceEvidence(env: AppBindings, original: Original) {
  if (original.evidenceEncoding === null) {
    if (
      original.evidenceObjectKey !== null ||
      original.sourceMetadataObjectKey !== null ||
      original.snapshotObjectKey !== null
    )
      throw unavailable();
    return preservedOriginalSchema.parse(original);
  }
  if (original.evidenceEncoding !== "typed-tree-v1" || original.mimeKind !== "original")
    throw unavailable();
  try {
    const wire = decodeV2Evidence(
      await archiveEvidenceBytes(
        env,
        original.evidenceObjectKey,
        original.evidenceSize,
        original.evidenceSha256,
        PORTABLE_V2_LIMITS.evidenceBytes,
      ),
    );
    if (
      wire.sha256 !== original.sha256 ||
      wire.size !== original.size ||
      wire.metadata.sha256 !== original.sourceMetadataSha256 ||
      wire.metadata.size !== original.sourceMetadataSize
    )
      throw unavailable();
    return evidenceFromParts(
      wire,
      await archiveEvidenceBytes(
        env,
        original.sourceMetadataObjectKey,
        original.sourceMetadataSize,
        original.sourceMetadataSha256,
        PORTABLE_V2_LIMITS.sourceMetadataBytes,
      ),
    );
  } catch {
    throw unavailable();
  }
}
