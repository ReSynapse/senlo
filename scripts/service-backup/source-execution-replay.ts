/** Isolated bounded execution transitions. Independent source/index/grammar checks are mandatory. No application imports. */
/** Trusted private bounded execution over retained original source bytes. */
import { z } from "zod";
import {
  archiveSha256,
  utf16Bytes,
  importMappingRule,
  sourceMappingExecutionBinding,
  sourceMappingExecutionProjection,
  type SourceMappingExecutionBinding,
  type SourceMappingExecutionProjection,
} from "./source-execution-codecs.ts";
import { ArchiveBlockSha256, archiveBlockSha256State } from "./execution-block-hash.ts";
import { sourceFixtureMetadata as encodeArchiveMetadata } from "./source-fixture.ts";
import { decodeOfflineMappingTree as decodeArchiveMetadata } from "./import-mapping.ts";
import {
  sourcePlanRecord,
  SOURCE_PLAN_LIMITS,
  type SourcePlanRecord,
  importMappingSelectorHash,
  checkImportMappingRule,
  protonFolder,
} from "./mapping-replay-codecs.ts";
import {
  resolveSourceImportMappingWinnersStep,
  type SourceImportMappingWinnerPorts,
  type SourceImportMappingWinnersInput,
} from "./execution-winners-replay.ts";
import {
  evaluateImportMappingProjection,
  type ImportMappingCurrentCategory,
  type ImportMappingProjectionState,
} from "./execution-projection-replay.ts";
import {
  beginProtonMetadataStream,
  stepProtonMetadataStream,
  encodeProtonMetadataCheckpoint,
  decodeProtonMetadataCheckpoint,
  type ProtonMetadataCheckpoint,
  type ProtonMetadataStreamPorts,
} from "./proton-metadata-replay.ts";

export const SOURCE_MAPPING_EXECUTION_LIMITS = Object.freeze({
  cursorBytes: 1536 * 1024,
  metadataBytes: 16384,
  probes: 32,
  stackOps: 2,
});
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  count = z.number().int().nonnegative().safe(),
  fields = ["folder", "category", "unread", "starred"] as const;
const winnersSchema = z
  .object({
    folder: importMappingRule.optional(),
    category: importMappingRule.optional(),
    unread: importMappingRule.optional(),
    starred: importMappingRule.optional(),
  })
  .strict();
const proofsSchema = z
  .object({
    folder: hash.optional(),
    category: hash.optional(),
    unread: hash.optional(),
    starred: hash.optional(),
  })
  .strict();
const cursorSchema = z
  .object({
    format: z.literal("senlo-source-mapping-execution-v1"),
    binding: sourceMappingExecutionBinding,
    recordSha256: hash,
    phase: z.enum(["base", "metadata", "labels", "project", "done"]),
    base: z.string().max(16384).nullable(),
    parser: z.unknown().nullable(),
    block: archiveBlockSha256State,
    tail: z.array(z.number().int().min(0).max(255)).max(63),
    labelCount: count.max(1000),
    systemMask: count.max(2047),
    queue: z.array(hash).max(8),
    probe: count.max(15),
    metadataDone: z.boolean(),
    spam: z.boolean(),
    winners: winnersSchema,
    proofs: proofsSchema,
    projection: sourceMappingExecutionProjection.nullable(),
    projectionSha256: hash.nullable(),
  })
  .strict();
type Cursor = z.output<typeof cursorSchema>;
export interface SourceMappingExecutionInput {
  binding: SourceMappingExecutionBinding;
  record: SourcePlanRecord;
}
export interface SourceMappingExecutionPorts extends SourceImportMappingWinnerPorts {
  readMetadataRange(start: number, end: number): Promise<Uint8Array>;
  spool: ProtonMetadataStreamPorts["spool"];
  readCategory(id: string): Promise<ImportMappingCurrentCategory | null>;
}
const SYSTEM_IDS = ["0", "1", "2", "3", "4", "6", "7", "8", "9", "10", "12"];
function invalid(): never {
  throw new Error("Original source mapping execution proof is inconsistent.");
}
function active(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error("Source mapping execution stopped."), { name: "AbortError" });
}
function same(a: unknown, b: unknown) {
  return (
    archiveSha256(encodeArchiveMetadata(a, SOURCE_MAPPING_EXECUTION_LIMITS.cursorBytes)) ===
    archiveSha256(encodeArchiveMetadata(b, SOURCE_MAPPING_EXECUTION_LIMITS.cursorBytes))
  );
}
function checkedInput(input: SourceMappingExecutionInput) {
  const binding = sourceMappingExecutionBinding.parse(input.binding),
    record = sourcePlanRecord.parse(input.record),
    recordSha256 = archiveSha256(encodeArchiveMetadata(record, SOURCE_PLAN_LIMITS.recordBytes));
  if (
    recordSha256 !== binding.sourceItemSha256 ||
    record.issue !== null ||
    !record.mime ||
    !record.normalized ||
    !record.receivedAt
  )
    invalid();
  if (binding.kind === "proton") {
    if (
      !binding.metadata ||
      !binding.labelsSha256 ||
      !record.metadata ||
      binding.metadata.size !== record.metadata.size ||
      binding.metadata.sha256 !== record.metadata.sha256 ||
      record.labelsIncomplete
    )
      invalid();
  } else if (binding.metadata !== null || binding.labelsSha256 !== null || record.metadata !== null)
    invalid();
  return { binding, record, recordSha256 };
}
function baseInput(value: ReturnType<typeof checkedInput>): SourceImportMappingWinnersInput {
  const { binding: b, record } = value;
  return {
    source: { kind: "source-v2", rootSha256: b.sourceRootSha256 },
    sourceItemId: b.sourceItemId,
    sourceItemSha256: b.sourceItemSha256,
    mappingId: b.mappingReviewId,
    mappingRootSha256: b.mappingRootSha256,
    indexRevision: b.verifiedIndexRevision,
    record,
    original: { originFolder: record.originFolder, folder: record.folder, categoryId: null },
    proton: null,
  };
}
function packed(bytes: Uint8Array) {
  let result = "";
  for (const byte of bytes) result += String.fromCharCode(byte);
  return result;
}
function unpacked(value: string) {
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const byte = value.charCodeAt(i);
    if (byte > 255) invalid();
    bytes[i] = byte;
  }
  return bytes;
}
function encode(cursor: Cursor) {
  return encodeArchiveMetadata(
    cursorSchema.parse(cursor),
    SOURCE_MAPPING_EXECUTION_LIMITS.cursorBytes,
  );
}
export function decodeSourceMappingExecutionCursor(
  bytes: Uint8Array,
  input?: SourceMappingExecutionInput,
): Cursor {
  const cursor = cursorSchema.parse(
    decodeArchiveMetadata(bytes, SOURCE_MAPPING_EXECUTION_LIMITS.cursorBytes),
  );
  if (input) {
    const value = checkedInput(input);
    if (!same(cursor.binding, value.binding) || cursor.recordSha256 !== value.recordSha256)
      invalid();
  }
  if (cursor.base !== null) unpacked(cursor.base);
  if (
    (cursor.phase === "base") !== (cursor.base !== null) ||
    (cursor.probe !== 0 && !cursor.queue.length)
  )
    invalid();
  if (cursor.parser !== null) {
    const parser = decodeProtonMetadataCheckpoint(
      encodeProtonMetadataCheckpoint(cursor.parser as ProtonMetadataCheckpoint),
    );
    if (
      !cursor.binding.metadata ||
      !same(parser.source, cursor.binding.metadata) ||
      cursor.block.bytes + cursor.tail.length !== parser.readOffset
    )
      invalid();
    cursor.parser = parser;
  }
  if (cursor.projection !== null) {
    if (
      cursor.phase !== "done" ||
      !same(cursor.projection.binding, cursor.binding) ||
      archiveSha256(
        encodeArchiveMetadata(cursor.projection, SOURCE_MAPPING_EXECUTION_LIMITS.cursorBytes),
      ) !== cursor.projectionSha256
    )
      invalid();
  } else if (cursor.phase === "done" || cursor.projectionSha256 !== null) invalid();
  if (
    cursor.phase !== "base" &&
    cursor.binding.kind === "proton" &&
    !cursor.metadataDone &&
    cursor.parser === null
  )
    invalid();
  if (cursor.metadataDone && cursor.parser !== null) invalid();
  for (const field of fields) {
    const rule = cursor.winners[field],
      proof = cursor.proofs[field];
    if ((rule === undefined) !== (proof === undefined)) invalid();
    if (rule) {
      checkImportMappingRule(
        { kind: "source-v2", rootSha256: cursor.binding.sourceRootSha256 },
        rule,
      );
      if (
        rule.action[field] === undefined ||
        importMappingSelectorHash(
          { kind: "source-v2", rootSha256: cursor.binding.sourceRootSha256 },
          rule.selector,
        ) !== proof
      )
        invalid();
    }
  }
  return cursor;
}
export function beginSourceMappingExecution(input: SourceMappingExecutionInput): Uint8Array {
  const { binding, recordSha256 } = checkedInput(input),
    engine = new ArchiveBlockSha256();
  try {
    return encode({
      format: "senlo-source-mapping-execution-v1",
      binding,
      recordSha256,
      phase: "base",
      base: "",
      parser: null,
      block: engine.checkpoint(),
      tail: [],
      labelCount: 0,
      systemMask: 0,
      queue: [],
      probe: 0,
      metadataDone: false,
      spam: false,
      winners: {},
      proofs: {},
      projection: null,
      projectionSha256: null,
    });
  } finally {
    engine.destroy();
  }
}
function original(
  record: SourcePlanRecord,
  kind: SourceMappingExecutionBinding["kind"],
  spam: boolean,
): ImportMappingProjectionState {
  return {
    folder: record.folder,
    originFolder: record.originFolder,
    spamVerdict: spam ? "spam" : "unknown",
    spamSource: spam ? (kind === "proton" ? "proton_import" : "archive_import") : "none",
    spamRevision: 0,
    spamClassifiedAt: null,
    deliveryState: record.originFolder === "sent" ? "sent" : "idle",
    categoryId: null,
    confidence: null,
    classificationModel: null,
    unread: record.unread,
    starred: record.starred,
  };
}
export async function stepSourceMappingExecution(
  input: SourceMappingExecutionInput,
  bytes: Uint8Array,
  ports: SourceMappingExecutionPorts,
  options: { signal?: AbortSignal } = {},
): Promise<{
  cursor: Uint8Array;
  done: boolean;
  projection: SourceMappingExecutionProjection | null;
  projectionSha256: string | null;
  probes: number;
  readBytes: number;
  stackOps: number;
}> {
  const signal = options.signal,
    value = checkedInput(input),
    cursor = decodeSourceMappingExecutionCursor(bytes, input),
    b = value.binding,
    source = { kind: "source-v2" as const, rootSha256: b.sourceRootSha256 };
  const earliest = ports.earliest.bind(ports),
    readRange = ports.readMetadataRange.bind(ports),
    readCategory = ports.readCategory.bind(ports),
    spool = {
      insert: ports.spool.insert.bind(ports.spool),
      get: ports.spool.get.bind(ports.spool),
    };
  let probes = 0,
    readBytes = 0,
    stackOps = 0;
  active(signal);
  const result = () => {
    active(signal);
    return {
      cursor: encode(cursor),
      done: cursor.phase === "done",
      projection: cursor.projection,
      projectionSha256: cursor.projectionSha256,
      probes,
      readBytes,
      stackOps,
    };
  };
  if (cursor.phase === "done") return result();
  if (cursor.phase === "base") {
    const step = await resolveSourceImportMappingWinnersStep(
      baseInput(value),
      { earliest },
      { ...(cursor.base ? { cursor: unpacked(cursor.base) } : {}), maxProbes: 32, signal },
    );
    active(signal);
    probes = step.probes;
    cursor.base = step.cursor === null ? null : packed(step.cursor);
    cursor.winners = step.winners;
    for (const field of fields) {
      const rule = cursor.winners[field];
      if (rule) cursor.proofs[field] = importMappingSelectorHash(source, rule.selector);
    }
    if (step.done) {
      if (b.kind === "proton") {
        cursor.parser = beginProtonMetadataStream(b.metadata!);
        cursor.phase = "metadata";
      } else {
        cursor.spam = value.record.originFolder === "inbox" && value.record.folder === "spam";
        cursor.phase = "project";
      }
    }
    return result();
  }
  if (cursor.phase === "metadata") {
    const metadata = b.metadata;
    if (!metadata || !cursor.parser || cursor.queue.length) invalid();
    const engine = new ArchiveBlockSha256(cursor.block);
    let tail = Uint8Array.from(cursor.tail);
    try {
      const parsed = await stepProtonMetadataStream(
        metadata,
        cursor.parser as ProtonMetadataCheckpoint,
        {
          spool,
          async readRange(start, end) {
            active(signal);
            if (start !== engine.checkpoint().bytes + tail.length) invalid();
            const data = await readRange(start, end);
            active(signal);
            if (!(data instanceof Uint8Array) || data.length !== end - start) invalid();
            const combined = new Uint8Array(tail.length + data.length);
            combined.set(tail);
            combined.set(data, tail.length);
            const whole = combined.length - (combined.length % 64);
            if (whole) engine.update(combined.subarray(0, whole));
            tail = combined.slice(whole);
            return data;
          },
        },
        { maxBytes: 16384, maxLabels: 8, maxStackOps: 2, signal },
      );
      active(signal);
      readBytes = parsed.readBytes;
      stackOps = parsed.stackOps;
      cursor.parser = parsed.checkpoint;
      cursor.block = engine.checkpoint();
      cursor.tail = Array.from(tail);
      for (const label of parsed.labelIds) {
        if (label.ordinal !== cursor.labelCount++ || !label.id || cursor.labelCount > 1000)
          invalid();
        cursor.queue.push(archiveSha256(utf16Bytes(label.id)));
        const system = SYSTEM_IDS.indexOf(label.id);
        if (system >= 0) cursor.systemMask |= 1 << system;
      }
      if (parsed.done) {
        const summary = parsed.summary,
          p = summary?.payload,
          ids = SYSTEM_IDS.filter((_, index) => !!(cursor.systemMask & (1 << index))),
          role = protonFolder(ids, []);
        if (engine.checkpoint().bytes + tail.length !== metadata.size) invalid();
        engine.update(tail);
        if (engine.digest() !== metadata.sha256) invalid();
        if (
          !summary ||
          summary.version !== 1 ||
          !summary.presence.ID ||
          !summary.presence.LabelIDs ||
          !p?.ID ||
          p.WriterType !== 0 ||
          p.labelsOverflow ||
          p.labelCount !== cursor.labelCount ||
          cursor.labelCount !== value.record.labelCount ||
          (p.Unread === 1) !== value.record.unread ||
          ids.includes("10") !== value.record.starred ||
          role.originFolder !== value.record.originFolder ||
          role.folder !== value.record.folder
        )
          invalid();
        cursor.spam =
          value.record.originFolder === "inbox" &&
          ["spam", "trash"].includes(value.record.folder) &&
          ids.includes("4") &&
          !ids.some((id) => ["1", "2", "7", "8", "9", "12"].includes(id));
        cursor.metadataDone = true;
        cursor.parser = null;
      }
      cursor.phase = cursor.queue.length ? "labels" : cursor.metadataDone ? "project" : "metadata";
      return result();
    } finally {
      engine.destroy();
    }
  }
  if (cursor.phase === "labels") {
    while (cursor.queue.length && probes < 32) {
      active(signal);
      const selector = {
          kind: "proton-label-id" as const,
          labelsSha256: b.labelsSha256!,
          labelIdSha256: cursor.queue[0]!,
        },
        selectorSha256 = importMappingSelectorHash(source, selector),
        field = fields[Math.floor(cursor.probe / 4)]!,
        condition = cursor.probe % 4,
        when = {
          originFolder: condition & 1 ? value.record.originFolder : null,
          folder: condition & 2 ? value.record.folder : null,
        };
      const candidate = await earliest({
        binding: {
          source,
          sourceItemId: b.sourceItemId,
          sourceItemSha256: b.sourceItemSha256,
          mappingId: b.mappingReviewId,
          mappingRootSha256: b.mappingRootSha256,
          indexRevision: b.verifiedIndexRevision,
        },
        selector,
        selectorSha256,
        field,
        when,
      });
      active(signal);
      probes++;
      if (candidate) {
        const rule = checkImportMappingRule(source, candidate.rule);
        if (
          candidate.mappingId !== b.mappingReviewId ||
          candidate.mappingRootSha256 !== b.mappingRootSha256 ||
          candidate.indexRevision !== b.verifiedIndexRevision ||
          candidate.selectorSha256 !== selectorSha256 ||
          candidate.ruleSha256 !== archiveSha256(encodeArchiveMetadata(rule, 1024 * 1024)) ||
          !same(rule.selector, selector) ||
          rule.when.originFolder !== when.originFolder ||
          rule.when.folder !== when.folder ||
          rule.action[field] === undefined
        )
          invalid();
        for (const saved of Object.values(cursor.winners))
          if (saved.ordinal === rule.ordinal && !same(saved, rule)) invalid();
        const prior = cursor.winners[field];
        if (!prior || rule.ordinal < prior.ordinal) {
          cursor.winners[field] = rule;
          cursor.proofs[field] = selectorSha256;
        }
      }
      if (++cursor.probe === 16) {
        cursor.probe = 0;
        cursor.queue.shift();
      }
    }
    if (!cursor.queue.length) cursor.phase = cursor.metadataDone ? "project" : "metadata";
    return result();
  }
  if (b.kind === "proton" && !cursor.metadataDone) invalid();
  const projected = await evaluateImportMappingProjection(
    {
      mode: "project",
      organizationId: b.organizationId,
      source,
      original: original(value.record, b.kind, cursor.spam),
      winners: cursor.winners,
      signal,
    },
    {
      async hasSelector(actual, selector, selectorSha256) {
        active(signal);
        if (!same(actual, source) || importMappingSelectorHash(source, selector) !== selectorSha256)
          return false;
        return fields.some(
          (field) =>
            cursor.proofs[field] === selectorSha256 &&
            cursor.winners[field] !== undefined &&
            same(cursor.winners[field]!.selector, selector),
        );
      },
      readCategory,
    },
  );
  active(signal);
  const action = cursor.winners.category?.action.category,
    category = action?.kind === "set" ? action.target : null;
  cursor.projection = sourceMappingExecutionProjection.parse({
    format: "senlo-source-mapping-projection-v1",
    binding: b,
    originalSpam: cursor.spam,
    state: projected.state,
    winners: cursor.winners,
    category,
    winningOrdinals: projected.winningOrdinals,
  });
  cursor.projectionSha256 = archiveSha256(
    encodeArchiveMetadata(cursor.projection, SOURCE_MAPPING_EXECUTION_LIMITS.cursorBytes),
  );
  cursor.phase = "done";
  return result();
}
