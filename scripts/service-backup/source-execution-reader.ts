/** Independent bounded original-item/file reads for publication replay. No
 * application imports. The enclosing audit also checks complete source history. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { sourceFixtureMetadata, sourceFixturePathKey } from "./source-fixture.ts";
import { decodeOfflineMappingTree } from "./import-mapping.ts";
import { sourcePlanRecord } from "./mapping-source-record.ts";
import type { OfflineMappingObjectReader } from "./import-mapping-active.ts";
const MAX = 1048576,
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  chunk = z.object({ size: z.number().int().positive().max(MAX), sha256: hash }).strict(),
  digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function invalid(): never {
  throw new Error("invalid_source_mapping_execution");
}
type Row = Record<string, unknown>;
export interface OfflineExecutionObjectReader extends OfflineMappingObjectReader {
  /** A content-addressed parser node has its hash in its key, but not its size. */
  readContentAddressed(key: string, maximum: number, sha256: string): Promise<Uint8Array | null>;
}
export function offlineSourceExecutionReader(
  db: D1Database,
  held: () => Promise<void>,
  objects: OfflineExecutionObjectReader,
  organizationId: string,
  sourceJournalId: string,
) {
  const readObject = async (key: string, size: number, sha256: string) => {
    await held();
    const bytes = await objects.read(key, size, sha256);
    await held();
    if (!(bytes instanceof Uint8Array) || bytes.length !== size || digest(bytes) !== sha256)
      invalid();
    return bytes;
  };
  const file = async (id: string) => {
    await held();
    const row = await db
      .prepare(
        "SELECT id,CASE WHEN typeof(path)='text' AND length(CAST(path AS BLOB))<=393218 THEN path END path,path_key,size,sha256,chunks,state,last_modified FROM mail_source_file WHERE id=? AND job_id=? AND organization_id=?",
      )
      .bind(id, sourceJournalId, organizationId)
      .first<Row>();
    if (
      !row ||
      row.state !== "verified" ||
      typeof row.path !== "string" ||
      !Number.isSafeInteger(row.size) ||
      Number(row.size) < 0 ||
      Number(row.size) > 8 * 1024 ** 4 ||
      !hash.safeParse(row.sha256).success ||
      !Number.isSafeInteger(row.last_modified)
    )
      invalid();
    const path: unknown = JSON.parse(row.path);
    if (
      typeof path !== "string" ||
      path.length > 65536 ||
      JSON.stringify(path) !== row.path ||
      sourceFixturePathKey(path) !== row.path_key ||
      row.chunks !== Math.ceil(Number(row.size) / MAX)
    )
      invalid();
    return {
      id: String(row.id),
      path,
      pathSha256: String(row.path_key),
      size: Number(row.size),
      sha256: String(row.sha256),
    };
  };
  const range = async (
    reference: { id: string; pathSha256: string; size: number; sha256: string },
    start: number,
    end: number,
  ) => {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end > reference.size ||
      end - start > 128 * 1024
    )
      invalid();
    const current = await file(reference.id);
    if (
      current.pathSha256 !== reference.pathSha256 ||
      current.size !== reference.size ||
      current.sha256 !== reference.sha256
    )
      invalid();
    const result = Buffer.alloc(end - start);
    for (let at = start; at < end;) {
      const index = Math.floor(at / MAX);
      await held();
      const part = await db
        .prepare(
          "SELECT id,CASE WHEN typeof(chunks)='text' AND length(CAST(chunks AS BLOB))<=16384 THEN chunks END chunks,received_mask FROM mail_source_part WHERE organization_id=? AND file_id=? AND part_index=?",
        )
        .bind(organizationId, reference.id, Math.floor(index / 32))
        .first<Row>();
      if (!part || typeof part.chunks !== "string") invalid();
      const chunks = z.array(chunk).max(32).parse(JSON.parse(part.chunks)),
        selected = chunks[index % 32];
      if (
        !selected ||
        !Number.isSafeInteger(part.received_mask) ||
        Math.floor(Number(part.received_mask) / 2 ** (index % 32)) % 2 !== 1 ||
        selected.size !== Math.min(MAX, reference.size - index * MAX)
      )
        invalid();
      const bytes = await readObject(
          `mail-source/${part.id}/${index % 32}`,
          selected.size,
          selected.sha256,
        ),
        offset = at % MAX,
        take = Math.min(end - at, bytes.length - offset);
      if (take <= 0) invalid();
      result.set(bytes.subarray(offset, offset + take), at - start);
      at += take;
    }
    return result;
  };
  const item = async (id: string, sha256: string) => {
    await held();
    const row = await db
      .prepare(
        "SELECT id,ordinal,size,sha256,CASE WHEN typeof(chunks)='text' AND length(CAST(chunks AS BLOB))<=4096 THEN chunks END chunks,state,source_file_id,metadata_file_id,source_key,received_mask FROM mail_source_item WHERE organization_id=? AND job_id=? AND id=?",
      )
      .bind(organizationId, sourceJournalId, id)
      .first<Row>();
    if (
      !row ||
      row.state !== "verified" ||
      row.sha256 !== sha256 ||
      typeof row.chunks !== "string" ||
      !Number.isSafeInteger(row.size) ||
      Number(row.size) < 1 ||
      Number(row.size) > 8 * MAX
    )
      invalid();
    const chunks = z.array(chunk).min(1).max(8).parse(JSON.parse(row.chunks));
    if (
      chunks.length !== Math.ceil(Number(row.size) / MAX) ||
      !Number.isSafeInteger(row.received_mask) ||
      Number(row.received_mask) !== 2 ** chunks.length - 1
    )
      invalid();
    const bytes = Buffer.alloc(Number(row.size));
    let at = 0;
    for (const [i, part] of chunks.entries()) {
      if (part.size !== Math.min(MAX, bytes.length - i * MAX)) invalid();
      const value = await readObject(`mail-source-item/${id}/${i}`, part.size, part.sha256);
      if (at + value.length > bytes.length) invalid();
      bytes.set(value, at);
      at += value.length;
    }
    if (at !== bytes.length || digest(bytes) !== sha256) invalid();
    const decoded = decodeOfflineMappingTree(bytes, 8 * MAX),
      record = sourcePlanRecord.parse(decoded);
    if (
      !sourceFixtureMetadata(decoded, 8 * MAX).equals(bytes) ||
      record.ordinal !== row.ordinal ||
      record.sourceKey !== row.source_key ||
      record.issue !== null ||
      !record.mime?.size ||
      !record.normalized?.size ||
      !record.receivedAt ||
      record.filename.length > 1000
    )
      invalid();
    if (record.source) {
      if (typeof row.source_file_id !== "string") invalid();
      const original = await file(row.source_file_id),
        locator = record.source;
      if (
        original.path !== locator.path ||
        locator.start > locator.end ||
        locator.end > original.size ||
        record.rawSize !== locator.end - locator.start
      )
        invalid();
    } else invalid();
    const metadata =
      typeof row.metadata_file_id === "string" ? await file(row.metadata_file_id) : null;
    if (
      (record.metadata === null) !== (metadata === null) ||
      (metadata &&
        (metadata.path !== record.metadata?.path ||
          metadata.size !== record.metadata?.size ||
          metadata.sha256 !== record.metadata?.sha256))
    )
      invalid();
    return { record, metadataFile: metadata };
  };
  return { file, range, item };
}
