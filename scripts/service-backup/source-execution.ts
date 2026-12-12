/** Independent owned execution recovery. Replays exact bounded transitions from
 * original bytes and independently audited immutable indices. Restored history
 * is evidence only; neither head currentness nor live categories are required. */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { sourceFixtureMetadata } from "./source-fixture.ts";
import {
  offlineMappingBytes,
  offlineMappingRoot,
  decodeOfflineMappingTree,
  offlineMappingSelectorHash,
} from "./import-mapping.ts";
import { offlineMappingVerificationIndex } from "./import-mapping-index.ts";
import { offlineMappedSourcePublication } from "./source-publications.ts";
import { offlineSourceRootHash } from "./source-profile.ts";
import {
  sourceMappingExecutionBinding,
  sourceMappingExecutionProjection,
  sourceMappedPublicationEntryMetadata,
} from "./source-execution-codecs.ts";
import {
  beginSourceMappingExecution,
  stepSourceMappingExecution,
  decodeSourceMappingExecutionCursor,
  SOURCE_MAPPING_EXECUTION_LIMITS,
} from "./source-execution-replay.ts";
import {
  offlineSourceExecutionReader,
  type OfflineExecutionObjectReader,
} from "./source-execution-reader.ts";
import { offlineProtonSourceFields } from "./proton-json.ts";
const MAX = SOURCE_MAPPING_EXECUTION_LIMITS.cursorBytes,
  hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function invalid(): never {
  throw new Error("invalid_source_mapping_execution");
}
function text(value: unknown): string {
  if (typeof value !== "string") invalid();
  const decoded: unknown = JSON.parse(value);
  if (typeof decoded !== "string") invalid();
  return decoded;
}
function same(a: unknown, b: unknown) {
  return sourceFixtureMetadata(a, MAX).equals(sourceFixtureMetadata(b, MAX));
}
type Row = Record<string, unknown>;
/** Caller has independently replayed the retained review/index before this audit. */
export async function auditOfflineSourceExecutions(
  db: D1Database,
  held: () => Promise<void>,
  objects: OfflineExecutionObjectReader,
) {
  await held();
  if (
    await db
      .prepare(
        "SELECT e.id FROM source_mapping_execution e LEFT JOIN mail_import_job j ON j.id=e.publication_id AND j.organization_id=e.organization_id LEFT JOIN mail_source_item i ON i.id=e.source_item_id AND i.job_id=j.source_journal_id AND i.organization_id=e.organization_id WHERE j.id IS NULL OR j.mapping_review_id IS NULL OR i.id IS NULL OR i.state!='verified' OR i.sha256 IS NOT e.source_item_sha256 LIMIT 1",
      )
      .first()
  )
    invalid();
  let after: string | undefined;
  for (;;) {
    await held();
    const query = db.prepare(
        `SELECT CAST(e._rowid_ AS TEXT) rid,e.id,json_quote(e.organization_id) organization_json,e.publication_id,e.source_item_id,e.source_item_sha256,e.revision,e.state,CASE WHEN typeof(e.cursor)='blob' AND length(e.cursor)<=${MAX} THEN e.cursor END cursor,CASE WHEN typeof(e.projection)='blob' AND length(e.projection)<=${MAX} THEN e.projection END projection,e.projection_sha256,j.metadata publication_metadata,s.root source_root,r.root mapping_root FROM source_mapping_execution e JOIN mail_import_job j ON j.id=e.publication_id AND j.organization_id=e.organization_id JOIN mail_source_job s ON s.id=j.source_journal_id AND s.organization_id=j.organization_id AND s.mailbox_id=j.mailbox_id JOIN import_mapping_review r ON r.id=j.mapping_review_id AND r.organization_id=j.organization_id ${after === undefined ? "" : "WHERE e._rowid_>CAST(? AS INTEGER)"} ORDER BY e._rowid_ LIMIT 1`,
      ),
      row = await (after === undefined ? query : query.bind(after)).first<Row>();
    if (!row) break;
    if (typeof row.rid !== "string") invalid();
    after = row.rid;
    if (
      typeof row.id !== "string" ||
      !z.uuid().safeParse(row.id).success ||
      typeof row.source_item_id !== "string" ||
      typeof row.source_item_sha256 !== "string" ||
      !Number.isSafeInteger(row.revision) ||
      Number(row.revision) < 0 ||
      !["preparing", "prepared"].includes(String(row.state)) ||
      typeof row.publication_metadata !== "string" ||
      typeof row.source_root !== "string"
    )
      invalid();
    const metadata = offlineMappedSourcePublication.parse(JSON.parse(row.publication_metadata)),
      organizationId = text(row.organization_json),
      source = JSON.parse(row.source_root) as {
        source: string;
        labels?: { sha256: string } | null;
      },
      mapping = offlineMappingRoot(offlineMappingBytes(row.mapping_root));
    if (
      metadata.publicationId !== row.publication_id ||
      metadata.sourceRootSha256 !== offlineSourceRootHash(row.source_root) ||
      mapping.sha256 !== metadata.mappingRootSha256 ||
      mapping.root.source.kind !== "source-v2" ||
      mapping.root.source.rootSha256 !== metadata.sourceRootSha256 ||
      !["proton", "eml", "mbox"].includes(source.source)
    )
      invalid();
    const reader = offlineSourceExecutionReader(
        db,
        held,
        objects,
        organizationId,
        metadata.sourceJournalId,
      ),
      item = await reader.item(row.source_item_id, row.source_item_sha256),
      metadataFile = item.metadataFile;
    const { format: _format, ...publication } = metadata,
      binding = sourceMappingExecutionBinding.parse({
        ...publication,
        organizationId,
        executionId: row.id,
        sourceItemId: row.source_item_id,
        sourceItemSha256: row.source_item_sha256,
        kind: source.source,
        labelsSha256: source.source === "proton" ? (source.labels?.sha256 ?? null) : null,
        metadata:
          metadataFile === null
            ? null
            : { id: metadataFile.id, size: metadataFile.size, sha256: metadataFile.sha256 },
      }),
      input = { binding, record: item.record },
      saved = offlineMappingBytes(row.cursor),
      target = decodeSourceMappingExecutionCursor(saved, input);
    if (!sourceFixtureMetadata(target, MAX).equals(saved)) invalid();
    if (
      (row.state === "prepared") !== (target.phase === "done") ||
      (row.state === "prepared") !== (row.projection !== null && row.projection_sha256 !== null)
    )
      invalid();
    if (target.projection === null) {
      if (row.projection !== null || row.projection_sha256 !== null) invalid();
    } else {
      const projection = offlineMappingBytes(row.projection);
      if (
        hash(projection) !== row.projection_sha256 ||
        target.projectionSha256 !== row.projection_sha256 ||
        !sourceFixtureMetadata(
          sourceMappingExecutionProjection.parse(decodeOfflineMappingTree(projection, MAX)),
          MAX,
        ).equals(projection) ||
        !sourceFixtureMetadata(target.projection, MAX).equals(projection)
      )
        invalid();
    }
    // Every mapped descriptor points at this exact proved terminal preparation.
    // Query by execution alone first so a forged cross-tenant reference cannot
    // disappear behind an owner-filtered join.
    await held();
    const linked = await db
      .prepare(
        "SELECT json_quote(id) id_json,json_quote(organization_id) organization_json,json_quote(job_id) job_json,protocol_version,json_quote(source_item_id) source_item_json,json_quote(source_record_id) source_record_json,source_ordinal,source_fingerprint,source_key,sha256,size,filename,folder,origin_folder,received_at,unread,starred,source_metadata_verified,source_spam_verdict,json_quote(labels) labels_json,CASE WHEN typeof(metadata)='text' AND length(CAST(metadata AS BLOB))<=16384 THEN json_quote(metadata) ELSE '!' END metadata_json FROM mail_import_entry WHERE source_mapping_execution_id=? ORDER BY _rowid_ LIMIT 1",
      )
      .bind(binding.executionId)
      .first<Row>();
    if (linked) {
      if (row.state !== "prepared" || !target.projection || !target.projectionSha256) invalid();
      const entry = sourceMappedPublicationEntryMetadata.parse(
          JSON.parse(text(linked.metadata_json)),
        ),
        projection = target.projection,
        record = item.record,
        sourceText = record.metadata ?? {
          size: new TextEncoder().encode(record.generatedMetadata ?? "{}").length,
          sha256: hash(new TextEncoder().encode(record.generatedMetadata ?? "{}")),
        };
      const { format: _entryFormat, ...entryBinding } = entry;
      for (const key of Object.keys(publication) as (keyof typeof publication)[])
        if (entryBinding[key] !== publication[key]) invalid();
      if (
        text(linked.organization_json) !== organizationId ||
        text(linked.job_json) !== binding.publicationId ||
        linked.protocol_version !== 3 ||
        text(linked.labels_json) !== "[]" ||
        text(linked.source_item_json) !== binding.sourceItemId ||
        text(linked.source_record_json) !== binding.sourceItemId ||
        linked.source_ordinal !== record.ordinal ||
        linked.source_fingerprint !== binding.sourceItemSha256 ||
        linked.source_key !== record.sourceKey ||
        linked.sha256 !== record.mime!.sha256 ||
        linked.size !== record.mime!.size ||
        linked.filename !== record.filename ||
        linked.folder !== projection.state.folder ||
        linked.origin_folder !== record.originFolder ||
        linked.received_at !== record.receivedAt ||
        linked.unread !== +projection.state.unread ||
        linked.starred !== +projection.state.starred ||
        entry.executionId !== binding.executionId ||
        entry.executionRevision !== row.revision ||
        entry.projectionSha256 !== target.projectionSha256 ||
        entry.sourceItemId !== binding.sourceItemId ||
        entry.ordinal !== record.ordinal ||
        entry.id !== record.mime!.sha256 ||
        entry.fingerprint !== binding.sourceItemSha256 ||
        entry.normalized.size !== record.normalized!.size ||
        entry.normalized.sha256 !== record.normalized!.sha256 ||
        entry.attachmentCount !== record.normalized!.attachmentCount ||
        entry.sourceText.size !== sourceText.size ||
        entry.sourceText.sha256 !== sourceText.sha256 ||
        entry.logicalBytes < record.mime!.size ||
        (linked.source_metadata_verified === 1 &&
          linked.source_spam_verdict !== (projection.originalSpam ? "spam" : "unknown"))
      )
        invalid();
      await held();
      if (
        await db
          .prepare(
            "SELECT id FROM mail_import_entry WHERE source_mapping_execution_id=? AND id!=? LIMIT 1",
          )
          .bind(binding.executionId, text(linked.id_json))
          .first()
      )
        invalid();
    }
    const directory = mkdtempSync(join(tmpdir(), "senlo-source-execution-audit-")),
      scratch = new DatabaseSync(join(directory, "scratch.sqlite"));
    try {
      scratch.exec("CREATE TABLE spool(key TEXT PRIMARY KEY,bytes BLOB NOT NULL)");
      const spool = {
        async insert(key: string, bytes: Uint8Array) {
          await held();
          const sha = key.slice("proton-metadata-stack/".length);
          if (
            !/^proton-metadata-stack\/[a-f0-9]{64}$/.test(key) ||
            bytes.length > 16384 ||
            hash(bytes) !== sha
          )
            invalid();
          // Every node generated on the adopted replay path must survive, including
          // nodes no longer reachable from the final parser head. Extra losing nodes
          // stay opaque raw objects and never become adopted progress.
          const retained = await objects.readContentAddressed(
            `source-mapping-execution/${binding.executionId}/${key}`,
            16384,
            sha,
          );
          if (!retained || !Buffer.from(bytes).equals(retained)) invalid();
          const old = scratch.prepare("SELECT bytes FROM spool WHERE key=?").get(key);
          if (old && !Buffer.from(old.bytes as Uint8Array).equals(bytes)) invalid();
          return (
            scratch.prepare("INSERT OR IGNORE INTO spool VALUES(?,?)").run(key, bytes).changes === 1
          );
        },
        async get(key: string) {
          await held();
          const value = scratch.prepare("SELECT bytes FROM spool WHERE key=?").get(key);
          return value ? new Uint8Array(value.bytes as Uint8Array) : null;
        },
      };
      let cursor = beginSourceMappingExecution(input),
        revision = 0,
        grammarChecked = false;
      // No arbitrary observation deadline: the exact persisted revision bounds the
      // replay. Every transition must move its bytes and a done state is terminal.
      while (revision < Number(row.revision)) {
        await held();
        const before = decodeSourceMappingExecutionCursor(cursor, input);
        if (before.phase === "done") invalid();
        const step = await stepSourceMappingExecution(input, cursor, {
          spool,
          async readMetadataRange(start, end) {
            if (!metadataFile) invalid();
            return reader.range(metadataFile, start, end);
          },
          async earliest(query) {
            if (
              query.binding.mappingId !== binding.mappingReviewId ||
              query.binding.mappingRootSha256 !== binding.mappingRootSha256 ||
              query.binding.indexRevision !== binding.verifiedIndexRevision ||
              query.binding.sourceItemId !== binding.sourceItemId ||
              query.binding.sourceItemSha256 !== binding.sourceItemSha256 ||
              query.binding.source.kind !== "source-v2" ||
              query.binding.source.rootSha256 !== binding.sourceRootSha256 ||
              query.selectorSha256 !==
                offlineMappingSelectorHash(query.binding.source, query.selector)
            )
              invalid();
            await held();
            const indexed = await db
              .prepare(
                "SELECT CASE WHEN typeof(bytes)='blob' AND length(bytes)<=1048576 THEN bytes END bytes FROM import_mapping_index INDEXED BY mapping_index_earliest WHERE organization_id=? AND review_id=? AND kind='rule-field' AND selector_sha256=? AND field=? AND when_origin IS ? AND when_folder IS ? ORDER BY ordinal LIMIT 1",
              )
              .bind(
                organizationId,
                binding.mappingReviewId,
                query.selectorSha256,
                query.field,
                query.when.originFolder,
                query.when.folder,
              )
              .first<Row>();
            if (!indexed) return null;
            const entry = offlineMappingVerificationIndex(offlineMappingBytes(indexed.bytes), {
              organizationId,
              reviewId: binding.mappingReviewId,
              sourceJournalId: binding.sourceJournalId,
              sourceRootSha256: binding.sourceRootSha256,
              mappingRootSha256: binding.mappingRootSha256,
            }).entry;
            if (
              entry.kind !== "rule-field" ||
              entry.value.field !== query.field ||
              !same(entry.value.rule.selector, query.selector) ||
              entry.value.rule.when.originFolder !== query.when.originFolder ||
              entry.value.rule.when.folder !== query.when.folder
            )
              invalid();
            return {
              mappingId: binding.mappingReviewId,
              mappingRootSha256: binding.mappingRootSha256,
              indexRevision: binding.verifiedIndexRevision,
              selectorSha256: query.selectorSha256,
              rule: entry.value.rule,
              ruleSha256: hash(sourceFixtureMetadata(entry.value.rule, 1048576)),
            };
          },
          async readCategory(id) {
            // Projection uses the immutable reviewed target; current category state is
            // a runtime publication guard and cannot invalidate historical recovery.
            const current = decodeSourceMappingExecutionCursor(cursor, input),
              action = current.winners.category?.action.category;
            if (!action || action.kind !== "set" || action.target.id !== id) invalid();
            return { ...action.target, id, organizationId };
          },
        });
        if (
          Buffer.from(cursor).equals(step.cursor) ||
          step.probes > 32 ||
          step.readBytes > 16384 ||
          step.stackOps > 2
        )
          invalid();
        cursor = step.cursor;
        revision++;
        const next = decodeSourceMappingExecutionCursor(cursor, input);
        if (binding.kind === "proton" && next.metadataDone && !grammarChecked) {
          if (!metadataFile) invalid();
          const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }),
            whole = createHash("sha256");
          let document = "";
          for (let start = 0; start < metadataFile.size; start += 128 * 1024) {
            const bytes = await reader.range(
              metadataFile,
              start,
              Math.min(metadataFile.size, start + 128 * 1024),
            );
            whole.update(bytes);
            document += decoder.decode(bytes, { stream: true });
            if (document.length > 8 * 1048576 + 1) invalid();
          }
          document += decoder.decode();
          if (whole.digest("hex") !== metadataFile.sha256) invalid();
          const parsed = offlineProtonSourceFields(document),
            p = parsed.payload;
          if (
            parsed.version !== 1 ||
            !p?.ID ||
            !p.LabelIDs ||
            p.labelsOverflow ||
            p.WriterType !== 0 ||
            p.labelCount !== item.record.labelCount ||
            (p.Unread === 1) !== item.record.unread
          )
            invalid();
          grammarChecked = true;
        }
      }
      if (
        !Buffer.from(cursor).equals(saved) ||
        !same(decodeSourceMappingExecutionCursor(cursor, input), target)
      )
        invalid();
    } finally {
      scratch.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
  await held();
}
