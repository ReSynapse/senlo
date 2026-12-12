/** Isolated winner transition mechanics; indexed candidate ports are independently audited. */
/** Original-source selector walk and indexed first-match resolution. This port
 * is a server authority boundary: its immutable index must already be verified
 * against the complete mapping declaration (including unique rule ordinals).
 * Negative LIMIT 1 results must be authoritative, not UI-supplied candidates.
 * Cursors are trusted, owned journal state; never accept them from a client. */
import { z } from "zod";
import {
  ArchiveSha256,
  archiveSha256,
  utf16Bytes,
  categoryDefinitionHash,
  importMappingSource,
  importMappingSelector,
  importMappingRule,
  type ImportMappingSelector,
  type ImportMappingRule,
  SOURCE_JSON_LIMITS,
} from "./source-execution-codecs.ts";
import { ArchiveBlockSha256, archiveBlockSha256State } from "./execution-block-hash.ts";
import { sourceFixtureMetadata as encodeArchiveMetadata } from "./source-fixture.ts";
import { decodeOfflineMappingTree as decodeArchiveMetadata } from "./import-mapping.ts";
import {
  archivePathKey,
  sourcePlanRecord,
  importMappingSelectorHash,
  type SourcePlanRecord,
} from "./mapping-replay-codecs.ts";
import type {
  ImportMappingProjectionField,
  ImportMappingProjectionWinners,
} from "./execution-projection-replay.ts";

export const IMPORT_MAPPING_WINNER_LIMITS = Object.freeze({ cursorBytes: 16 * 1024, probes: 32 });
const fields = ["folder", "category", "unread", "starred"] as const,
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  count = z
    .number()
    .int()
    .nonnegative()
    .safe()
    .refine((n) => !Object.is(n, -0)),
  origin = z.enum(["inbox", "sent", "drafts"]),
  folder = z.enum(["inbox", "sent", "drafts", "archive", "trash", "spam"]),
  whenSchema = z.object({ originFolder: origin.nullable(), folder: folder.nullable() }).strict(),
  mappingSchema = z
    .object({ mappingId: z.uuid(), mappingRootSha256: hash, indexRevision: count })
    .strict(),
  bindingSchema = mappingSchema
    .extend({ source: importMappingSource, sourceItemId: z.uuid(), sourceItemSha256: hash })
    .strict(),
  indexedSchema = mappingSchema
    .extend({ rule: importMappingRule, selectorSha256: hash, ruleSha256: hash })
    .strict(),
  winnersSchema = z
    .object({
      folder: indexedSchema.optional(),
      category: indexedSchema.optional(),
      unread: indexedSchema.optional(),
      starred: indexedSchema.optional(),
    })
    .strict(),
  cursorSchema = z
    .object({
      format: z.literal("senlo-source-mapping-winners-v1"),
      inputSha256: hash,
      phase: count.max(5),
      label: count.max(SOURCE_JSON_LIMITS.labels),
      scan: count.max(65536),
      block: archiveBlockSha256State,
      tail: z.array(z.number().int().min(0).max(255)).max(63),
      exactPathSha256: hash.nullable(),
      pending: importMappingSelector.nullable(),
      probe: count.max(15),
      winners: winnersSchema,
    })
    .strict();
type Cursor = z.output<typeof cursorSchema>;
export type SourceImportMappingWinnerBinding = z.output<typeof bindingSchema>;
export type IndexedImportMappingWinner = z.output<typeof indexedSchema>;
export interface SourceImportMappingWinnersInput extends SourceImportMappingWinnerBinding {
  /** Caller independently verified the complete retained record bytes against
   * sourceItemSha256. Labels here are original display context, never raw IDs. */
  record: SourcePlanRecord;
  original: {
    originFolder: SourcePlanRecord["originFolder"];
    folder: SourcePlanRecord["folder"];
    categoryId: null;
  };
  /** Independently derived from retained Proton metadata, tied to root.labels.sha256.
   * null means non-Proton, not an inferred missing-label fallback. */
  proton: { labelsSha256: string; rawLabelIds: readonly string[] } | null;
}
export interface SourceImportMappingWinnerQuery {
  binding: Readonly<SourceImportMappingWinnerBinding>;
  selector: Readonly<ImportMappingSelector>;
  selectorSha256: string;
  field: ImportMappingProjectionField;
  /** Exact indexed condition, including the explicit wildcard NULL variants.
   * SQL: selector+field+these two conditions ORDER BY ordinal LIMIT 1. */
  when: z.output<typeof whenSchema>;
}
export interface SourceImportMappingWinnerPorts {
  earliest(query: SourceImportMappingWinnerQuery): Promise<IndexedImportMappingWinner | null>;
}
export interface SourceImportMappingWinnerStep {
  done: boolean;
  cursor: Uint8Array | null;
  winners: ImportMappingProjectionWinners;
  probes: number;
  /** Work diagnostic: prefix bytes processed this step, excluding input proof
   * hashing. Across a walk each UTF16 path byte is processed at most twice. */
  hashedPathBytes: number;
}
function invalid(): never {
  throw new Error("Original source mapping proof or winner index is inconsistent.");
}
function active(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error("Source mapping resolution stopped."), { name: "AbortError" });
}
function ruleHash(rule: ImportMappingRule) {
  return archiveSha256(encodeArchiveMetadata(rule, 1024 * 1024));
}
function sameRule(a: IndexedImportMappingWinner, b: IndexedImportMappingWinner) {
  return a.ruleSha256 === b.ruleSha256;
}
function canonicalPath(path: string) {
  if (!path || path[0] === "/" || /^[a-z]:/i.test(path)) invalid();
  let start = 0;
  for (let i = 0; i <= path.length; i++) {
    if (path[i] === "\\" || path.charCodeAt(i) === 0) invalid();
    if (i !== path.length && path[i] !== "/") continue;
    const size = i - start;
    if (
      size === 0 ||
      (path[start] === "." && (size === 1 || (size === 2 && path[start + 1] === ".")))
    )
      invalid();
    start = i + 1;
  }
}
function input(input: SourceImportMappingWinnersInput, first: boolean) {
  const binding = bindingSchema.parse({
      source: input.source,
      sourceItemId: input.sourceItemId,
      sourceItemSha256: input.sourceItemSha256,
      mappingId: input.mappingId,
      mappingRootSha256: input.mappingRootSha256,
      indexRevision: input.indexRevision,
    }),
    record = sourcePlanRecord.parse(input.record),
    original = z
      .object({ originFolder: origin, folder, categoryId: z.null() })
      .strict()
      .parse(input.original),
    proof = input.proton;
  if (
    binding.source.kind !== "source-v2" ||
    original.originFolder !== record.originFolder ||
    original.folder !== record.folder
  )
    invalid();
  const path = record.source?.path ?? null;
  // Initial one-pass validation never split/materializes all ancestors. On
  // resume the trusted retained item hash binds this same original path.
  if (first && path !== null) canonicalPath(path);
  if (
    proof !== null &&
    (!hash.safeParse(proof.labelsSha256).success ||
      !Array.isArray(proof.rawLabelIds) ||
      proof.rawLabelIds.length > SOURCE_JSON_LIMITS.labels)
  )
    invalid();
  if (proof !== null && record.labelCount !== proof.rawLabelIds.length) invalid();
  const proton =
    proof === null
      ? null
      : { labelsSha256: proof.labelsSha256, rawLabelIds: [...proof.rawLabelIds] };
  const digest = new ArchiveSha256();
  try {
    digest.update(
      encodeArchiveMetadata(
        {
          domain: "senlo-source-mapping-winner-input-v1",
          binding,
          original,
          sourceKey: record.sourceKey,
          ordinal: record.ordinal,
          pathCodeUnits: path?.length ?? null,
          labelsSha256: proton?.labelsSha256 ?? null,
          labelCount: proton?.rawLabelIds.length ?? 0,
        },
        16384,
      ),
    );
    let units = 0;
    for (const id of proton?.rawLabelIds ?? []) {
      if (
        typeof id !== "string" ||
        id.length > SOURCE_JSON_LIMITS.fieldCodeUnits ||
        (units += id.length) > SOURCE_JSON_LIMITS.codeUnits
      )
        invalid();
      const size = new Uint8Array(4);
      new DataView(size.buffer).setUint32(0, id.length, true);
      digest.update(size);
      for (let offset = 0; offset < id.length * 2; offset += 65536)
        digest.update(utf16Bytes(id, offset, Math.min(id.length * 2, offset + 65536)));
    }
    Object.freeze(binding.source);
    return {
      binding: Object.freeze(binding),
      original,
      record,
      path,
      proton,
      inputSha256: digest.digest(),
    };
  } finally {
    digest.destroy();
  }
}
type Input = ReturnType<typeof input>;
function initial(value: Input): Cursor {
  const engine = new ArchiveBlockSha256();
  try {
    return {
      format: "senlo-source-mapping-winners-v1",
      inputSha256: value.inputSha256,
      phase: 0,
      label: 0,
      scan: 0,
      block: engine.checkpoint(),
      tail: [],
      exactPathSha256: value.path === null ? null : archivePathKey(value.path),
      pending: null,
      probe: 0,
      winners: {},
    };
  } finally {
    engine.destroy();
  }
}
function saved(bytes: Uint8Array, value: Input): Cursor {
  const cursor = cursorSchema.parse(
    decodeArchiveMetadata(bytes, IMPORT_MAPPING_WINNER_LIMITS.cursorBytes),
  );
  if (
    cursor.inputSha256 !== value.inputSha256 ||
    cursor.scan > (value.path?.length ?? 0) ||
    cursor.label > (value.proton?.rawLabelIds.length ?? 0) ||
    cursor.block.bytes + cursor.tail.length !== cursor.scan * 2 ||
    (cursor.exactPathSha256 === null) !== (value.path === null)
  )
    invalid();
  const tail = utf16Bytes(value.path ?? "", cursor.block.bytes, cursor.scan * 2);
  if (cursor.tail.some((byte, i) => byte !== tail[i])) invalid();
  if (
    cursor.phase === 0 ||
    cursor.phase === 5 ||
    (cursor.phase < 3 && cursor.scan !== 0) ||
    (cursor.phase < 4 && cursor.label !== 0) ||
    (!cursor.pending && cursor.probe !== 0)
  )
    invalid();
  const engine = new ArchiveBlockSha256(cursor.block);
  engine.destroy();
  const pending = cursor.pending;
  if (pending) {
    if (cursor.phase === 1) {
      if (
        pending.kind !== "source-folder-group" ||
        pending.originFolder !== value.original.originFolder ||
        pending.folder !== value.original.folder
      )
        invalid();
    } else if (cursor.phase === 2) {
      if (
        pending.kind !== "source-container" ||
        pending.mode !== "exact-file" ||
        pending.pathSha256 !== cursor.exactPathSha256
      )
        invalid();
    } else if (cursor.phase === 3) {
      if (
        value.path === null ||
        pending.kind !== "source-container" ||
        pending.mode !== "directory-subtree" ||
        (cursor.scan === 0
          ? pending.pathSha256 !== archivePathKey("")
          : value.path[cursor.scan - 1] !== "/")
      )
        invalid();
    } else if (cursor.phase === 4) {
      const id = value.proton?.rawLabelIds[cursor.label - 1];
      if (
        id === undefined ||
        pending.kind !== "proton-label-id" ||
        pending.labelsSha256 !== value.proton?.labelsSha256 ||
        pending.labelIdSha256 !== archiveSha256(utf16Bytes(id))
      )
        invalid();
    } else invalid();
  }
  if (cursor.phase === 4 && cursor.scan !== (value.path?.length ?? 0)) invalid();
  checkWinners(cursor.winners, value);
  return cursor;
}
function checkWinner(candidate: IndexedImportMappingWinner, value: Input) {
  if (
    candidate.mappingId !== value.binding.mappingId ||
    candidate.mappingRootSha256 !== value.binding.mappingRootSha256 ||
    candidate.indexRevision !== value.binding.indexRevision ||
    candidate.ruleSha256 !== ruleHash(candidate.rule) ||
    candidate.selectorSha256 !==
      importMappingSelectorHash(value.binding.source, candidate.rule.selector)
  )
    invalid();
  const rule = candidate.rule,
    selector = rule.selector;
  if (
    selector.kind === "portable-category" ||
    selector.kind === "portable-folder-group" ||
    (selector.kind === "source-folder-group" &&
      (selector.originFolder !== value.original.originFolder ||
        selector.folder !== value.original.folder)) ||
    (rule.when.originFolder !== null && rule.when.originFolder !== value.original.originFolder) ||
    (rule.when.folder !== null && rule.when.folder !== value.original.folder)
  )
    invalid();
  const category = rule.action.category;
  if (category?.kind === "set") {
    const { name, description, color, definitionSha256 } = category.target;
    if (categoryDefinitionHash({ name, description, color }) !== definitionSha256) invalid();
  }
}
function checkWinners(winners: Cursor["winners"], value: Input) {
  const seen = new Map<number, string>();
  for (const field of fields) {
    const candidate = winners[field];
    if (!candidate) continue;
    checkWinner(candidate, value);
    if (candidate.rule.action[field] === undefined) invalid();
    const prior = seen.get(candidate.rule.ordinal);
    if (prior !== undefined && prior !== candidate.ruleSha256) invalid();
    seen.set(candidate.rule.ordinal, candidate.ruleSha256);
  }
}
/** Advances a forward-only UTF16 byte stream. Each ancestor digest clones only
 * eight compression words and the <64-byte tail, never its entire prefix. */
function nextSelector(cursor: Cursor, value: Input): ImportMappingSelector | null {
  if (cursor.phase === 0) {
    cursor.phase = 1;
    return {
      kind: "source-folder-group",
      originFolder: value.original.originFolder,
      folder: value.original.folder,
    };
  }
  if (cursor.phase === 1) {
    cursor.phase = 2;
    if (cursor.exactPathSha256 !== null)
      return { kind: "source-container", mode: "exact-file", pathSha256: cursor.exactPathSha256 };
  }
  if (cursor.phase === 2) {
    cursor.phase = 3;
    if (value.path !== null)
      return {
        kind: "source-container",
        mode: "directory-subtree",
        pathSha256: archivePathKey(""),
      };
  }
  if (cursor.phase === 3) {
    const path = value.path ?? "",
      engine = new ArchiveBlockSha256(cursor.block);
    function append(code: number) {
      cursor.tail.push(code & 255, code >>> 8);
      if (cursor.tail.length === 64) {
        engine.update(Uint8Array.from(cursor.tail));
        cursor.tail = [];
        cursor.block = engine.checkpoint();
      }
    }
    try {
      while (cursor.scan < path.length) {
        const code = path.charCodeAt(cursor.scan);
        if (code === 47) {
          const copy = new ArchiveBlockSha256(cursor.block);
          let pathSha256: string;
          try {
            copy.update(Uint8Array.from(cursor.tail));
            pathSha256 = copy.digest();
          } finally {
            copy.destroy();
          }
          append(code);
          cursor.scan++;
          return { kind: "source-container", mode: "directory-subtree", pathSha256 };
        }
        append(code);
        cursor.scan++;
      }
      cursor.phase = 4;
    } finally {
      engine.destroy();
    }
  }
  if (cursor.phase === 4) {
    const id = value.proton?.rawLabelIds[cursor.label];
    if (id !== undefined) {
      cursor.label++;
      return {
        kind: "proton-label-id",
        labelsSha256: value.proton!.labelsSha256,
        labelIdSha256: archiveSha256(utf16Bytes(id)),
      };
    }
    cursor.phase = 5;
  }
  return null;
}
/** Exhausts every original selector and four exact original/wildcard condition
 * combinations per field. Minima over those LIMIT1 probes prove first-match
 * against the independently verified immutable index, without scanning rules.
 * Cursor storage/CAS and retained item/index ownership remain caller duties. */
export async function resolveSourceImportMappingWinnersStep(
  original: SourceImportMappingWinnersInput,
  ports: SourceImportMappingWinnerPorts,
  options: { cursor?: Uint8Array; maxProbes?: number; signal?: AbortSignal } = {},
): Promise<SourceImportMappingWinnerStep> {
  const signal = options.signal,
    earliest = ports.earliest.bind(ports);
  active(signal);
  const maximum = options.maxProbes ?? IMPORT_MAPPING_WINNER_LIMITS.probes;
  if (!Number.isInteger(maximum) || maximum < 1 || maximum > IMPORT_MAPPING_WINNER_LIMITS.probes)
    invalid();
  const value = input(original, options.cursor === undefined),
    cursor = options.cursor ? saved(options.cursor, value) : initial(value),
    start = cursor.scan;
  let probes = 0;
  while (probes < maximum) {
    active(signal);
    cursor.pending ??= nextSelector(cursor, value);
    if (!cursor.pending) break;
    const field = fields[Math.floor(cursor.probe / 4)]!,
      condition = cursor.probe % 4,
      when = {
        originFolder: condition & 1 ? value.original.originFolder : null,
        folder: condition & 2 ? value.original.folder : null,
      },
      selectorSha256 = importMappingSelectorHash(value.binding.source, cursor.pending),
      result = await earliest({
        binding: value.binding,
        selector: Object.freeze({ ...cursor.pending }),
        selectorSha256,
        field,
        when: Object.freeze(when),
      });
    active(signal);
    probes++;
    if (result !== null) {
      const candidate = indexedSchema.parse(result);
      checkWinner(candidate, value);
      if (
        candidate.selectorSha256 !== selectorSha256 ||
        candidate.rule.when.originFolder !== when.originFolder ||
        candidate.rule.when.folder !== when.folder ||
        candidate.rule.action[field] === undefined
      )
        invalid();
      for (const other of Object.values(cursor.winners))
        if (other && other.rule.ordinal === candidate.rule.ordinal && !sameRule(other, candidate))
          invalid();
      const prior = cursor.winners[field];
      if (!prior || candidate.rule.ordinal < prior.rule.ordinal) cursor.winners[field] = candidate;
    }
    if (++cursor.probe === 16) {
      cursor.probe = 0;
      cursor.pending = null;
    }
  }
  const done = cursor.phase === 5 && cursor.pending === null,
    winners: ImportMappingProjectionWinners = {};
  for (const field of fields)
    if (cursor.winners[field]) winners[field] = cursor.winners[field]!.rule;
  const bytes = done
    ? null
    : encodeArchiveMetadata(cursorSchema.parse(cursor), IMPORT_MAPPING_WINNER_LIMITS.cursorBytes);
  return {
    done,
    cursor: bytes,
    winners,
    probes,
    hashedPathBytes:
      (cursor.scan - start) * 2 + (options.cursor ? 0 : (value.path?.length ?? 0) * 2),
  };
}
