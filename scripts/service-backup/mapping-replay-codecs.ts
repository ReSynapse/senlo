/** Operator-local schemas and independent source/witness/category proofs.
 * This module has no storage or application imports. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { sourceFixtureMetadata, SOURCE_FIXTURE_INVENTORY_START } from "./source-fixture.ts";
import {
  offlineMappingSourceRootSchema,
  offlineMappingRootSchema,
  offlineMappingStreamSummarySchema,
  offlineMappingCatalogRecordSchema,
  offlineMappingRuleSchema,
  offlineMappingSelectorHash,
  offlineMappingPage,
  offlineMappingRoot,
  IMPORT_MAPPING_LIMITS,
  IMPORT_MAPPING_ZERO_HASH,
} from "./import-mapping.ts";
export { IMPORT_MAPPING_LIMITS, IMPORT_MAPPING_ZERO_HASH };
export const sourceImportRoot = offlineMappingSourceRootSchema;
export type SourceImportRoot = z.output<typeof sourceImportRoot>;
export const importMappingRoot = offlineMappingRootSchema;
export type ImportMappingRoot = z.output<typeof importMappingRoot>;
export const importMappingStreamSummary = offlineMappingStreamSummarySchema;
export type ImportMappingStreamSummary = z.output<typeof importMappingStreamSummary>;
export type ImportMappingCatalogRecord = z.output<typeof offlineMappingCatalogRecordSchema>;
export type ImportMappingRule = z.output<typeof offlineMappingRuleSchema>;
export type ImportMappingCategoryTarget = Extract<
  NonNullable<ImportMappingRule["action"]["category"]>,
  { kind: "set" }
>["target"];
export {
  sourcePlanRecord,
  SOURCE_PLAN_LIMITS,
  type SourcePlanRecord,
} from "./mapping-source-record.ts";
export const archiveSha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export const archivePathKey = (path: string) => archiveSha256(Buffer.from(path, "utf16le"));
export const ARCHIVE_V2_INVENTORY_START = SOURCE_FIXTURE_INVENTORY_START;
export function archiveV2InventoryNext(previous: string, id: string, fingerprint: string) {
  const bytes = Buffer.from(JSON.stringify({ fingerprint, id })),
    length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return createHash("sha256")
    .update(Buffer.from(previous, "hex"))
    .update(length)
    .update(bytes)
    .digest("hex");
}
export function bindImportMappingSourceRoot(_kind: "source-v2", bytes: Uint8Array) {
  return { kind: "source-v2" as const, rootSha256: archiveSha256(bytes) };
}
export function fileFolder(filename: string, _notes: string[], source: string) {
  const label = (filename.split("/").slice(-2, -1)[0] ?? "Archive").replace(/\.(?:mbox|mbx)$/i, ""),
    kind = label.toLowerCase();
  const folder =
    source === "mbox" && ["spam", "junk"].includes(kind)
      ? "spam"
      : ["inbox", "sent", "drafts", "archive", "trash"].includes(kind)
        ? kind
        : "archive";
  return { folder, originFolder: folder === "sent" || folder === "drafts" ? folder : "inbox" };
}
export function protonFolder(ids: string[], _notes: string[]) {
  const originFolder = ids.some((id) => ["1", "8", "9", "12"].includes(id))
    ? "drafts"
    : ids.some((id) => ["2", "7"].includes(id))
      ? "sent"
      : "inbox";
  return {
    originFolder,
    folder: ids.includes("3")
      ? "trash"
      : originFolder === "drafts"
        ? "drafts"
        : ids.includes("4") && originFolder === "inbox"
          ? "spam"
          : ids.includes("6")
            ? "archive"
            : originFolder === "sent"
              ? "sent"
              : ids.includes("0")
                ? "inbox"
                : "archive",
  };
}
export const encodeImportMappingRoot = (value: ImportMappingRoot) =>
  sourceFixtureMetadata(importMappingRoot.parse(value), 16384);
export const hashImportMappingRoot = (value: ImportMappingRoot) =>
  offlineMappingRoot(encodeImportMappingRoot(value)).sha256;
export const decodeImportMappingPage = (bytes: Uint8Array) => offlineMappingPage(bytes).page;
export const encodeImportMappingPage = (value: ReturnType<typeof decodeImportMappingPage>) =>
  sourceFixtureMetadata(value, 1048576);
export const hashImportMappingPage = (bytes: Uint8Array) => offlineMappingPage(bytes).sha256;
export const importMappingSelectorHash = offlineMappingSelectorHash;
function invalid(): never {
  throw new Error("invalid_mapping_semantic_evidence");
}
export function checkImportMappingCatalogRecord(
  source: ImportMappingRoot["source"],
  value: ImportMappingCatalogRecord,
) {
  const record = offlineMappingCatalogRecordSchema.parse(value),
    s = record.selector,
    w = record.witness;
  if (
    source.kind !== "source-v2" ||
    s.kind.startsWith("portable-") ||
    record.selectorSha256 !== offlineMappingSelectorHash(source, s)
  )
    invalid();
  if (
    s.kind === "proton-label-id" &&
    (!w || !("labelId" in w) || archivePathKey(w.labelId) !== s.labelIdSha256)
  )
    invalid();
  if (s.kind === "source-container") {
    if (!w || !("path" in w) || typeof w.path !== "string") invalid();
    const p = w.path;
    if (
      p === ""
        ? s.mode !== "directory-subtree"
        : p.length > 65536 ||
          p.includes("\\") ||
          p.startsWith("/") ||
          /^[a-z]:/i.test(p) ||
          p.includes("\0") ||
          p.split("/").some((x) => !x || x === "." || x === "..")
    )
      invalid();
    if (archivePathKey(p) !== s.pathSha256) invalid();
  }
  return record;
}
export function checkImportMappingRule(
  source: ImportMappingRoot["source"],
  value: ImportMappingRule,
) {
  const rule = offlineMappingRuleSchema.parse(value);
  if (source.kind !== "source-v2" || rule.selector.kind.startsWith("portable-")) invalid();
  const category = rule.action.category;
  if (category?.kind === "set") {
    const { name, description, color, definitionSha256 } = category.target;
    const domain = sourceFixtureMetadata(
      { domain: "senlo-import-mapping-category-definition-v1" },
      1024,
    );
    if (
      createHash("sha256")
        .update(domain)
        .update(sourceFixtureMetadata({ name, description, color }, 4096))
        .digest("hex") !== definitionSha256
    )
      invalid();
  }
  return rule;
}
