/** Offline active-state replay. Private scratch is disk-backed and discarded;
 * no source/target SQL is changed and no provider/application code is loaded. */
import { createHash } from "node:crypto";
import { mkdtempSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  sourceFixtureMetadata,
  SourceFixtureInventory,
  sourceFixtureFilePacket,
} from "./source-fixture.ts";
import {
  decodeOfflineMappingTree,
  offlineMappingBytes,
  offlineMappingRoot,
} from "./import-mapping.ts";
import {
  offlineMappingVerificationIndex,
  type OfflineMappingVerificationBinding,
  type OfflineMappingVerificationIndexEntry,
} from "./import-mapping-index.ts";
import {
  beginImportMappingProvider,
  decodeImportMappingProviderCursor,
  encodeImportMappingProviderCursor,
  stepImportMappingProvider,
  ImportMappingProviderError,
  type ImportMappingProviderFile,
  type ImportMappingProviderPorts,
} from "./mapping-provider-replay.ts";
import {
  beginImportMappingSemantics,
  decodeImportMappingSemanticsCursor,
  encodeImportMappingSemanticsCursor,
  stepImportMappingSemantics,
  ImportMappingSemanticsError,
  type ImportMappingSemanticsPorts,
} from "./mapping-semantics-replay.ts";
import {
  sourceImportRoot,
  sourcePlanRecord,
  archivePathKey,
  checkImportMappingCatalogRecord,
  protonFolder,
} from "./mapping-replay-codecs.ts";
import { offlineProtonSourceFields, offlineProtonSourceLabels } from "./proton-json.ts";
import { ProtonLabelStreamError } from "./proton-label-replay.ts";
import { ProtonMetadataStreamError } from "./proton-metadata-replay.ts";
const MAX = 1048576,
  digest = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
function decline(): never {
  throw new Error("unprovable_mapping_declaration");
}
function invalid(): never {
  throw new Error("invalid_mapping_active_verification");
}
function same(a: unknown, b: unknown, max = MAX) {
  return sourceFixtureMetadata(a, max).equals(sourceFixtureMetadata(b, max));
}
function futureRejection(error: unknown): null {
  if (
    ((error instanceof ImportMappingProviderError ||
      error instanceof ProtonLabelStreamError ||
      error instanceof ProtonMetadataStreamError ||
      error instanceof ImportMappingSemanticsError) &&
      (error.code === "invalid" || error.code === "unsupported")) ||
    (error instanceof Error &&
      ["unprovable_mapping_declaration", "invalid_mapping_semantic_evidence"].includes(
        error.message,
      ))
  )
    return null;
  throw error;
}
export interface OfflineMappingObjectReader {
  /** Exact owned immutable object, independently checked by caller and audit.
   * Each source chunk is at most one MiB; no whole-file API is permitted. */
  read(key: string, size: number, sha256: string): Promise<Uint8Array>;
}
type Row = Record<string, unknown>;
export async function auditOfflineActiveMapping(
  db: D1Database,
  held: () => Promise<void>,
  input: Row,
  objects: OfflineMappingObjectReader,
) {
  const root = offlineMappingRoot(offlineMappingBytes(input.root)).root,
    source = sourceImportRoot.parse(JSON.parse(String(input.source_root))),
    binding: OfflineMappingVerificationBinding = {
      organizationId: String(input.organization_id),
      reviewId: String(input.id),
      sourceJournalId: String(input.source_journal_id),
      sourceRootSha256: root.source.rootSha256,
      mappingRootSha256: String(input.root_sha256),
    },
    raw = offlineMappingBytes(input.verification_cursor),
    cursorValue = decodeOfflineMappingTree(raw, MAX);
  if (
    input.state !== "declared" ||
    input.verification_revision === 0 ||
    !cursorValue ||
    typeof cursorValue !== "object" ||
    !("format" in cursorValue)
  )
    invalid();
  const format = cursorValue.format;
  if (
    format !== "senlo-import-mapping-provider-v1" &&
    format !== "senlo-import-mapping-semantics-v1"
  )
    invalid();
  const targetProvider =
      format === "senlo-import-mapping-provider-v1"
        ? decodeImportMappingProviderCursor(raw, source, binding)
        : null,
    targetSemantic =
      format === "senlo-import-mapping-semantics-v1"
        ? decodeImportMappingSemanticsCursor(raw, root, binding)
        : null;
  if (targetProvider?.phase === "done") invalid();
  if (
    input.verification_state === "verified" &&
    (!targetSemantic || targetSemantic.phase !== "done")
  )
    invalid();
  if (!["verifying", "verified"].includes(String(input.verification_state))) invalid();
  const directory = mkdtempSync(join(tmpdir(), "senlo-mapping-audit-"));
  chmodSync(directory, 0o700);
  let scratch: DatabaseSync | undefined;
  try {
    scratch = new DatabaseSync(join(directory, "facts.sqlite"));
    chmodSync(join(directory, "facts.sqlite"), 0o600);
    scratch.exec(
      "PRAGMA journal_mode=DELETE; PRAGMA temp_store=FILE; PRAGMA cache_size=-1024; CREATE TABLE fact(kind TEXT,key TEXT,bytes BLOB,PRIMARY KEY(kind,key)) WITHOUT ROWID; CREATE TABLE extra(kind TEXT,key TEXT,bytes BLOB,PRIMARY KEY(kind,key)) WITHOUT ROWID;",
    );
    const sql = scratch;
    let spoolTable = "fact";
    const put = (entry: OfflineMappingVerificationIndexEntry, table = "fact") => {
      const bytes = sourceFixtureMetadata(
          { format: "senlo-import-mapping-index-v1", ...binding, entry },
          MAX,
        ),
        decoded = offlineMappingVerificationIndex(bytes, binding),
        existing = sql
          .prepare(`SELECT bytes FROM ${table} WHERE kind=? AND key=?`)
          .get(entry.kind, decoded.key);
      if (existing && !Buffer.from(existing.bytes as Uint8Array).equals(bytes)) invalid();
      sql
        .prepare(`INSERT OR IGNORE INTO ${table} VALUES(?,?,?)`)
        .run(entry.kind, decoded.key, bytes);
    };
    const get = (kind: string, key: string) => {
      const row = sql
        .prepare(
          "SELECT bytes FROM fact WHERE kind=? AND key=? UNION ALL SELECT bytes FROM extra WHERE kind=? AND key=? LIMIT 1",
        )
        .get(kind, key, kind, key);
      return row ? offlineMappingVerificationIndex(row.bytes as Uint8Array, binding).entry : null;
    };
    const readObject = async (key: string, size: number, sha: string) => {
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX) invalid();
      await held();
      const bytes = await objects.read(key, size, sha);
      await held();
      if (!(bytes instanceof Uint8Array) || bytes.length !== size || digest(bytes) !== sha)
        invalid();
      return bytes;
    };
    const ownedFile = async (id: string) => {
      await held();
      const row = await db
        .prepare(
          "SELECT id,CASE WHEN typeof(path)='text' AND length(CAST(path AS BLOB))<=393218 THEN path END path,path_key,size,sha256,chunks,state,last_modified FROM mail_source_file WHERE id=? AND job_id=? AND organization_id=?",
        )
        .bind(id, binding.sourceJournalId, binding.organizationId)
        .first<Row>();
      if (
        !row ||
        row.state !== "verified" ||
        typeof row.path !== "string" ||
        row.path.length > 393218 ||
        !Number.isSafeInteger(row.size) ||
        Number(row.size) < 0 ||
        Number(row.size) > 8 * 1024 ** 4 ||
        typeof row.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(row.sha256) ||
        !Number.isSafeInteger(row.last_modified)
      )
        invalid();
      const path: unknown = JSON.parse(row.path);
      if (
        typeof path !== "string" ||
        path.length > 65536 ||
        JSON.stringify(path) !== row.path ||
        archivePathKey(path) !== row.path_key ||
        row.chunks !== Math.ceil(Number(row.size) / MAX)
      )
        invalid();
      return { ...row, path } as Row & {
        id: string;
        path: string;
        path_key: string;
        size: number;
        sha256: string;
        chunks: number;
        last_modified: number;
      };
    };
    const range = async (file: ImportMappingProviderFile, start: number, end: number) => {
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < start ||
        end > file.size ||
        end - start > 128 * 1024
      )
        invalid();
      const current = await ownedFile(file.id);
      if (
        current.path_key !== file.pathSha256 ||
        current.size !== file.size ||
        current.sha256 !== file.sha256
      )
        invalid();
      const result = Buffer.alloc(end - start);
      for (let at = start; at < end;) {
        const index = Math.floor(at / MAX),
          part = await db
            .prepare(
              "SELECT id,CASE WHEN typeof(chunks)='text' AND length(CAST(chunks AS BLOB))<=16384 THEN chunks END chunks,received_mask FROM mail_source_part WHERE organization_id=? AND file_id=? AND part_index=?",
            )
            .bind(binding.organizationId, file.id, Math.floor(index / 32))
            .first<Row>();
        if (!part || typeof part.chunks !== "string" || part.chunks.length > 16384) invalid();
        const chunks = z
            .array(
              z
                .object({
                  size: z.number().int().positive().max(MAX),
                  sha256: z.string().regex(/^[a-f0-9]{64}$/),
                })
                .strict(),
            )
            .max(32)
            .parse(JSON.parse(part.chunks)),
          chunk = chunks[index % 32];
        if (
          !chunk ||
          Math.floor(Number(part.received_mask) / 2 ** (index % 32)) % 2 !== 1 ||
          chunk.size !== Math.min(MAX, file.size - index * MAX)
        )
          invalid();
        const bytes = await readObject(
            `mail-source/${part.id}/${index % 32}`,
            chunk.size,
            chunk.sha256,
          ),
          offset = at % MAX,
          take = Math.min(end - at, bytes.length - offset);
        if (take <= 0) invalid();
        result.set(bytes.subarray(offset, offset + take), at - start);
        at += take;
      }
      return result;
    };
    const fileEvidence = (
      file: Awaited<ReturnType<typeof ownedFile>>,
    ): ImportMappingProviderFile => ({
      id: file.id,
      pathSha256: file.path_key,
      size: file.size,
      sha256: file.sha256,
    });
    const text = async (file: ImportMappingProviderFile) => {
      if (file.size > 32 * MAX) invalid();
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }),
        whole = createHash("sha256");
      let value = "";
      const decode = (bytes?: Uint8Array) => {
        try {
          return decoder.decode(bytes, { stream: bytes !== undefined });
        } catch {
          throw Object.assign(new Error("invalid_proton_document"), {
            name: "OfflineProtonDocumentError",
          });
        }
      };
      for (let start = 0; start < file.size; start += 128 * 1024) {
        const bytes = await range(file, start, Math.min(file.size, start + 128 * 1024));
        whole.update(bytes);
        value += decode(bytes);
        if (value.length > 8 * MAX + 1)
          throw Object.assign(new Error("invalid_proton_document"), {
            name: "OfflineProtonDocumentError",
          });
      }
      value += decode();
      if (whole.digest("hex") !== file.sha256) invalid();
      return value;
    };
    // Recompute the complete original inventory without retaining file arrays.
    const files = new SourceFixtureInventory();
    let after = "",
      fileCount = 0,
      fileBytes = 0;
    while (true) {
      await held();
      const row = await db
        .prepare(
          "SELECT id,path_key FROM mail_source_file WHERE organization_id=? AND job_id=? AND path_key>? ORDER BY path_key LIMIT 1",
        )
        .bind(binding.organizationId, binding.sourceJournalId, after)
        .first<Row>();
      if (!row) break;
      const file = await ownedFile(String(row.id));
      if (file.path_key <= after) invalid();
      after = file.path_key;
      fileCount++;
      fileBytes += file.size;
      files.add(
        file.path_key,
        digest(
          sourceFixtureFilePacket({
            path: file.path,
            size: file.size,
            sha256: file.sha256,
            chunks: file.chunks,
            lastModified: file.last_modified,
          }),
        ),
      );
    }
    if (
      fileCount !== source.sourceFileCount ||
      fileBytes !== source.sourceBytes ||
      files.digest() !== source.sourceFilesSha256
    )
      invalid();
    const readItem: ImportMappingProviderPorts["readItem"] = async (ordinal) => {
      await held();
      const row = await db
        .prepare(
          "SELECT id,ordinal,size,sha256,CASE WHEN typeof(chunks)='text' AND length(CAST(chunks AS BLOB))<=4096 THEN chunks END chunks,state,source_file_id,metadata_file_id,source_key FROM mail_source_item WHERE organization_id=? AND job_id=? AND ordinal=?",
        )
        .bind(binding.organizationId, binding.sourceJournalId, ordinal)
        .first<Row>();
      if (
        !row ||
        row.state !== "verified" ||
        typeof row.chunks !== "string" ||
        row.chunks.length > 4096 ||
        !Number.isSafeInteger(row.size) ||
        Number(row.size) > 8 * MAX ||
        Number(row.size) < 1
      )
        invalid();
      const chunks = z
        .array(
          z
            .object({
              size: z.number().int().positive().max(MAX),
              sha256: z.string().regex(/^[a-f0-9]{64}$/),
            })
            .strict(),
        )
        .min(1)
        .max(8)
        .parse(JSON.parse(row.chunks));
      const bytes = Buffer.alloc(Number(row.size));
      let at = 0;
      for (const [i, chunk] of chunks.entries()) {
        const part = await readObject(`mail-source-item/${row.id}/${i}`, chunk.size, chunk.sha256);
        if (at + part.length > bytes.length) invalid();
        bytes.set(part, at);
        at += part.length;
      }
      if (at !== bytes.length || digest(bytes) !== row.sha256) invalid();
      const decoded = decodeOfflineMappingTree(bytes, 8 * MAX),
        record = sourcePlanRecord.parse(decoded);
      if (
        !sourceFixtureMetadata(decoded, 8 * MAX).equals(bytes) ||
        record.ordinal !== ordinal ||
        record.sourceKey !== row.source_key
      )
        invalid();
      if (record.source) {
        if (row.source_file_id === null) invalid();
        const file = await ownedFile(String(row.source_file_id)),
          locator = record.source;
        if (
          file.path !== locator.path ||
          locator.start > locator.end ||
          locator.end > file.size ||
          record.rawSize !== locator.end - locator.start ||
          locator.dialect !== source.mboxDialect
        )
          invalid();
        if (
          locator.dialect === null &&
          (locator.start !== 0 ||
            locator.end !== file.size ||
            record.filename !== file.path ||
            (record.mime &&
              (record.mime.size !== file.size ||
                record.mime.sha256 !== file.sha256 ||
                record.mime.chunks.some((chunk) => chunk.cursor !== null))))
        )
          invalid();
      } else if (row.source_file_id !== null || record.rawSize !== 0 || record.mime !== null)
        invalid();
      return {
        id: String(row.id),
        sha256: String(row.sha256),
        record,
        metadataFile:
          row.metadata_file_id === null
            ? null
            : fileEvidence(await ownedFile(String(row.metadata_file_id))),
      };
    };
    const ports: ImportMappingProviderPorts = {
      readItem,
      labelsFile: async () => {
        if (!source.labels) return null;
        const row = await db
          .prepare(
            "SELECT id FROM mail_source_file WHERE organization_id=? AND job_id=? AND path_key=?",
          )
          .bind(binding.organizationId, binding.sourceJournalId, source.labels.pathSha256)
          .first<Row>();
        if (!row) invalid();
        return fileEvidence(await ownedFile(String(row.id)));
      },
      readRange: range,
      spool: {
        insert: async (key, bytes) => {
          await held();
          const old = get("parser-spool", key);
          put(
            {
              kind: "parser-spool",
              value: { key, payload: Buffer.from(bytes).toString("latin1") },
            },
            spoolTable,
          );
          return old === null;
        },
        get: async (key) => {
          await held();
          const row = get("parser-spool", key);
          return row?.kind === "parser-spool" ? Buffer.from(row.value.payload, "latin1") : null;
        },
      },
      readMetadataIdPage: async ({ sourceItemId, pageIndex }) => {
        await held();
        const row = get(
          "metadata-id-page",
          `${sourceItemId}/${String(pageIndex).padStart(16, "0")}`,
        );
        if (row && row.kind !== "metadata-id-page") invalid();
        return row;
      },
    };
    const apply = (entries: OfflineMappingVerificationIndexEntry[], discard?: string) => {
      for (const entry of entries) put(entry);
      if (discard)
        sql
          .prepare("DELETE FROM fact WHERE kind='metadata-id-page' AND key>=? AND key<?")
          .run(discard + "/", discard + "0");
    };
    let provider = beginImportMappingProvider(source, binding),
      steps = 0;
    const completedMetadata = async (file: ImportMappingProviderFile, expectedValid: boolean) => {
      let value: string;
      try {
        value = await text(file);
      } catch (error) {
        if (!expectedValid && error instanceof Error && error.name === "OfflineProtonDocumentError")
          return null;
        throw error;
      }
      let parsed: ReturnType<typeof offlineProtonSourceFields>;
      try {
        parsed = offlineProtonSourceFields(value);
      } catch {
        if (expectedValid) invalid();
        return null;
      }
      const valid =
        parsed.version === 1 &&
        parsed.payload?.ID !== undefined &&
        parsed.payload.LabelIDs !== undefined;
      if (valid !== expectedValid) invalid();
      return parsed;
    };
    for (;;) {
      await held();
      if (targetProvider && encodeImportMappingProviderCursor(provider).equals(raw)) break;
      if (provider.phase === "done") {
        if (targetProvider) invalid();
        break;
      }
      const before = provider,
        step = await stepImportMappingProvider(source, binding, provider, ports, {
          maxBytes: 16384,
          maxStackOps: 2,
        });
      apply(step.entries, step.discardMetadataItemId);
      provider = step.cursor;
      steps++;
      // Independent complete grammar is consulted ONLY after actual completion.
      if (before.phase === "labels" && provider.phase !== "labels") {
        const file = before.labels?.file ?? (await ports.labelsFile());
        if (!file) invalid();
        let ordinal = 0;
        for (const label of offlineProtonSourceLabels(await text(file))) {
          const fact = get("label-definition", archivePathKey(label.ID));
          if (
            !fact ||
            fact.kind !== "label-definition" ||
            !same(fact.value, { ordinal: ordinal++, label })
          )
            invalid();
        }
        if (
          Number(
            sql.prepare("SELECT count(*) n FROM fact WHERE kind='label-definition'").get()!.n,
          ) !== ordinal
        )
          invalid();
      }
      if (before.item?.mode === "parse" && provider.item?.mode === "promote") {
        const parsed = await completedMetadata(before.item.file, true),
          payload = parsed?.payload;
        if (
          !parsed ||
          payload?.ID === undefined ||
          payload.LabelIDs === undefined ||
          payload.labelsOverflow ||
          payload.labelCount !== provider.item.ids
        )
          invalid();
        let seen = 0;
        for (let i = 0; i < provider.item.pages; i++) {
          const page = await ports.readMetadataIdPage({
            sourceItemId: before.item.id,
            pageIndex: i,
          });
          if (!page || page.value.firstOrdinal !== seen) invalid();
          for (const id of page.value.ids) if (id !== payload.LabelIDs[seen++]) invalid();
        }
        if (seen !== payload.labelCount) invalid();
        const original = before.item.original;
        if (
          original.issue === null &&
          (payload.WriterType !== 0 ||
            (payload.Unread === 1) !== original.unread ||
            payload.LabelIDs.includes("10") !== original.starred ||
            payload.labelCount !== original.labelCount ||
            original.labelsIncomplete)
        )
          invalid();
      }
      if (before.item?.mode === "parse" && provider.item === null) {
        const parsed = await completedMetadata(before.item.file, false),
          role = protonFolder(parsed?.payload?.LabelIDs ?? [], []);
        if (
          before.item.original.folder !== role.folder ||
          before.item.original.originFolder !== role.originFolder
        )
          invalid();
      }
      if (targetProvider && provider.ordinal > targetProvider.ordinal) invalid();
    }
    const prove: ImportMappingSemanticsPorts = {
      readPage: async (stream, index) => {
        await held();
        const row = await db
          .prepare(
            "SELECT CASE WHEN typeof(bytes)='blob' AND length(bytes)<=1048576 THEN bytes END bytes FROM import_mapping_page WHERE organization_id=? AND review_id=? AND stream=? AND page_index=?",
          )
          .bind(binding.organizationId, binding.reviewId, stream, index)
          .first<Row>();
        return row ? offlineMappingBytes(row.bytes) : null;
      },
      proveCategory: async () => {
        // Exact frozen definition digests/fields are checked. Current ownership or
        // values may change even after verification; recovery is historical, not
        // publication authority. The schema cannot prove past category ownership.
        await held();
      },
      readCatalog: async (key) => {
        const row = get("catalog", key);
        if (row && row.kind !== "catalog") invalid();
        return row;
      },
      proveCatalog: async (value) => {
        const record = checkImportMappingCatalogRecord(root.source, value),
          selector = record.selector,
          w = record.witness;
        await held();
        if (selector.kind === "source-folder-group") {
          if (!get("group", selector.originFolder + "/" + selector.folder)) decline();
        } else if (selector.kind === "proton-label-id") {
          if (
            source.source !== "proton" ||
            selector.labelsSha256 !== source.labels?.sha256 ||
            !w ||
            !("labelId" in w)
          )
            decline();
          const definition = get("label-definition", selector.labelIdSha256),
            used = get("label-used", selector.labelIdSha256);
          if (definition?.kind === "label-definition") {
            const label = definition.value.label;
            if (
              !same(w, {
                labelId: label.ID,
                name: label.Name,
                parentId: label.ParentID ?? null,
                path: label.Path ?? null,
              })
            )
              decline();
          } else if (
            !used ||
            !same(w, { labelId: w.labelId, name: null, parentId: null, path: null })
          )
            decline();
        } else if (selector.kind === "source-container") {
          if (!w || !("path" in w) || typeof w.path !== "string") decline();
          const path = w.path;
          if (selector.mode === "exact-file") {
            if (
              !(await db
                .prepare(
                  "SELECT id FROM mail_source_file WHERE organization_id=? AND job_id=? AND state='verified' AND path_key=? AND path=? LIMIT 1",
                )
                .bind(
                  binding.organizationId,
                  binding.sourceJournalId,
                  selector.pathSha256,
                  JSON.stringify(path),
                )
                .first())
            )
              decline();
          } else {
            const lower = path === "" ? '"' : JSON.stringify(path + "/").slice(0, -1),
              upper =
                lower.slice(0, -1) + String.fromCharCode(lower.charCodeAt(lower.length - 1) + 1),
              row = await db
                .prepare(
                  "SELECT path FROM mail_source_file WHERE organization_id=? AND job_id=? AND state='verified' AND path>=? COLLATE BINARY AND path<? COLLATE BINARY ORDER BY path COLLATE BINARY LIMIT 1",
                )
                .bind(binding.organizationId, binding.sourceJournalId, lower, upper)
                .first<Row>();
            if (
              !row ||
              typeof row.path !== "string" ||
              (path !== "" && !String(JSON.parse(row.path)).startsWith(path + "/"))
            )
              decline();
          }
        } else decline();
      },
    };
    if (targetSemantic) {
      let semantic = beginImportMappingSemantics(root, binding);
      for (;;) {
        await held();
        if (encodeImportMappingSemanticsCursor(semantic).equals(raw)) break;
        if (semantic.phase === "done") invalid();
        const step = await stepImportMappingSemantics(root, binding, semantic, prove);
        apply(step.entries);
        semantic = step.cursor;
        steps++;
      }
    }
    // Every committed fact must be present exactly. Extra rows from a lost CAS
    // are accepted only if this exact next deterministic step produces them.
    sql.exec("INSERT INTO extra SELECT * FROM fact");
    spoolTable = "extra";
    if (input.verification_state !== "verified") {
      if (targetProvider) {
        const step = await stepImportMappingProvider(source, binding, provider, ports, {
          maxBytes: 16384,
          maxStackOps: 2,
        }).catch(futureRejection);
        if (step)
          for (const entry of step.entries) {
            const encoded = sourceFixtureMetadata(
                { format: "senlo-import-mapping-index-v1", ...binding, entry },
                MAX,
              ),
              decoded = offlineMappingVerificationIndex(encoded, binding),
              old = sql
                .prepare("SELECT bytes FROM extra WHERE kind=? AND key=?")
                .get(entry.kind, decoded.key);
            // A duplicate immutable key with different evidence blocks that future
            // cursor commit. Nonconflicting earlier batch facts can still stage.
            if (!old || Buffer.from(old.bytes as Uint8Array).equals(encoded)) put(entry, "extra");
          }
      } else if (targetSemantic) {
        const step = await stepImportMappingSemantics(root, binding, targetSemantic, prove).catch(
          futureRejection,
        );
        if (step) for (const entry of step.entries) put(entry, "extra");
      }
    }
    // Replay may stage spool nodes before a failing/unchanged cursor. They are
    // safe private frames only; include them as next-step evidence, never facts.
    sql.exec("INSERT OR IGNORE INTO extra SELECT * FROM fact WHERE kind='parser-spool'");
    let actualAfter = "";
    while (true) {
      await held();
      const row = await db
        .prepare(
          "SELECT id,kind,data_key,inserted_revision,CASE WHEN typeof(bytes)='blob' AND length(bytes)<=1048576 THEN bytes END bytes FROM import_mapping_index WHERE organization_id=? AND review_id=? AND id>? ORDER BY id LIMIT 1",
        )
        .bind(binding.organizationId, binding.reviewId, actualAfter)
        .first<Row>();
      if (!row) break;
      actualAfter = String(row.id);
      const expected = sql
          .prepare("SELECT bytes FROM extra WHERE kind=? AND key=?")
          .get(String(row.kind), String(row.data_key)),
        committed = sql
          .prepare("SELECT bytes FROM fact WHERE kind=? AND key=?")
          .get(String(row.kind), String(row.data_key));
      if (
        !expected ||
        !Buffer.from(expected.bytes as Uint8Array).equals(offlineMappingBytes(row.bytes)) ||
        (!committed && row.inserted_revision !== Number(input.verification_revision) + 1) ||
        (committed &&
          Number(row.inserted_revision) >
            Number(input.verification_revision) - (input.verification_state === "verified" ? 1 : 0))
      )
        invalid();
      sql
        .prepare("DELETE FROM extra WHERE kind=? AND key=?")
        .run(String(row.kind), String(row.data_key));
      sql
        .prepare("DELETE FROM fact WHERE kind=? AND key=?")
        .run(String(row.kind), String(row.data_key));
    }
    if (sql.prepare("SELECT 1 FROM fact LIMIT 1").get()) invalid();
    if (input.verification_state === "verified" && sql.prepare("SELECT 1 FROM extra LIMIT 1").get())
      invalid();
    // Server protocol v1 reserves revision one for the atomic pending reset and
    // canonical begin cursor; every later engine step advances exactly once.
    if (
      1 + steps + (input.verification_state === "verified" ? 1 : 0) !==
      Number(input.verification_revision)
    )
      invalid();
    await held();
  } finally {
    try {
      scratch?.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}
