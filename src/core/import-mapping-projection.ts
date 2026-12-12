/** Local consistency checks for four indexed winners, never source authority.
 * The future journal verifier must build/verify the index and prove earliest
 * matching winners against retained evidence. Client-provided winners are not
 * publication proof. This module performs no publication or category creation. */
import { z } from "zod";
import { mailSchema, sourceFolderSchema } from "./contracts/mail.ts";
import {
  importMappingRule,
  importMappingSource,
  importMappingCategoryDefinition,
  type ImportMappingSource,
  type ImportMappingSelector,
} from "./contracts/import-mapping.ts";
import { categoryDefinitionHash, importMappingSelectorHash } from "./import-mapping-manifest.ts";
import { archiveSha256 } from "./archive-hash.ts";
import { encodeArchiveMetadata, utf16Bytes } from "./archive-metadata.ts";

const stateSchema = mailSchema
  .pick({
    folder: true,
    originFolder: true,
    spamVerdict: true,
    spamSource: true,
    spamRevision: true,
    spamClassifiedAt: true,
    deliveryState: true,
    categoryId: true,
    confidence: true,
    classificationModel: true,
    unread: true,
    starred: true,
  })
  // Import evidence keeps the retired `archive` as written (ADR 0250).
  .extend({ folder: sourceFolderSchema });
export type ImportMappingProjectionState = z.output<typeof stateSchema>;
const fields = ["folder", "category", "unread", "starred"] as const;
export type ImportMappingProjectionField = (typeof fields)[number];
const winnersSchema = z
  .object({
    folder: importMappingRule.optional(),
    category: importMappingRule.optional(),
    unread: importMappingRule.optional(),
    starred: importMappingRule.optional(),
  })
  .strict();
export type ImportMappingProjectionWinners = z.output<typeof winnersSchema>;
export type ImportMappingCurrentCategory = z.output<typeof importMappingCategoryDefinition> & {
  id: string;
  organizationId: string;
};
export interface ImportMappingProjectionPorts {
  /** Independently establish membership from the original item, not effective
   * fields or the candidate itself. Lookup may use a bounded disk index. A
   * directory-subtree predicate must not materialize all path ancestors. */
  hasSelector(
    source: Readonly<ImportMappingSource>,
    selector: Readonly<ImportMappingSelector>,
    sourceBoundSelectorSha256: string,
  ): boolean | Promise<boolean>;
  /** Future Worker callers derive organizationId from current membership and
   * independently query this row. Final publication still needs exact SQL CAS. */
  readCategory(
    id: string,
  ): ImportMappingCurrentCategory | null | Promise<ImportMappingCurrentCategory | null>;
}
export type ImportMappingProjectionInput =
  | {
      mode: "project";
      organizationId: string;
      original: ImportMappingProjectionState;
      source: ImportMappingSource;
      winners: ImportMappingProjectionWinners;
      signal?: AbortSignal;
    }
  | {
      mode: "duplicate";
      existing: ImportMappingProjectionState;
      signal?: AbortSignal;
    };
export interface ImportMappingProjectionResult {
  mode: "project" | "duplicate";
  state: ImportMappingProjectionState;
  /** Diagnostic provenance only. These ordinals cannot prove first-match. */
  winningOrdinals: Record<ImportMappingProjectionField, number | null>;
}
export type ImportMappingProjectionFailure =
  | "invalid_original"
  | "invalid_winner"
  | "selector_unproven"
  | "unsafe_folder"
  | "category_changed"
  | "category_unavailable";
export class ImportMappingProjectionError extends Error {
  constructor(readonly code: ImportMappingProjectionFailure) {
    super(
      "Import mapping no longer matches its original item or reviewed destination. Review the same request again.",
    );
    this.name = "ImportMappingProjectionError";
  }
}
function fail(code: ImportMappingProjectionFailure): never {
  throw new ImportMappingProjectionError(code);
}
function checkAbort(signal?: AbortSignal) {
  // React Native's installed abort-controller exposes aborted, but not the
  // newer throwIfAborted()/reason APIs. Keep this path platform-free.
  if (signal?.aborted)
    throw Object.assign(new Error("Import mapping projection stopped."), { name: "AbortError" });
}
function checkedState(value: ImportMappingProjectionState) {
  const result = stateSchema.safeParse(value);
  if (!result.success) fail("invalid_original");
  const state = result.data;
  if (
    (state.folder === "spam" && (state.originFolder !== "inbox" || state.spamVerdict !== "spam")) ||
    (state.spamVerdict === "spam" && !(["spam", "trash"] as string[]).includes(state.folder)) ||
    (state.spamVerdict !== "unknown" &&
      (state.spamSource === "none" || state.originFolder !== "inbox"))
  )
    fail("invalid_original");
  return state;
}
function emptyOrdinals(): ImportMappingProjectionResult["winningOrdinals"] {
  return { folder: null, category: null, unread: null, starred: null };
}

/** Preserves role, Spam provenance, delivery locks and all fields outside the
 * narrow state. Definition guards deliberately use value equality: current
 * mail_category has no monotonic revision, so A→B→A is indistinguishable from A.
 * No-op preserve accepts legacy valid role/folder combinations; actual folder
 * sets are constrained by the rule contract's original-state safety matrix. */
export async function evaluateImportMappingProjection(
  input: ImportMappingProjectionInput,
  ports: ImportMappingProjectionPorts,
): Promise<ImportMappingProjectionResult> {
  const signal = input.signal;
  checkAbort(signal);
  if (input.mode === "duplicate")
    return {
      mode: "duplicate",
      state: checkedState(input.existing),
      winningOrdinals: emptyOrdinals(),
    };
  const organizationId = input.organizationId,
    original = checkedState(input.original),
    sourceResult = importMappingSource.safeParse(input.source),
    parsed = winnersSchema.safeParse(input.winners);
  if (!sourceResult.success || !parsed.success || !organizationId) fail("invalid_winner");
  const source = Object.freeze(sourceResult.data),
    winners = parsed.data,
    ordinals = emptyOrdinals(),
    verified = new Map<number, string>();
  // At most four records. The manifest/index, not this function, establishes
  // whether an earlier matching candidate was omitted by its caller.
  for (const field of fields) {
    const winner = winners[field];
    if (!winner) continue;
    const selector = winner.selector,
      portableSelector =
        selector.kind === "portable-category" || selector.kind === "portable-folder-group";
    if (portableSelector === (source.kind === "source-v2")) fail("invalid_winner");
    if (
      (selector.kind === "source-folder-group" || selector.kind === "portable-folder-group") &&
      (selector.originFolder !== original.originFolder || selector.folder !== original.folder)
    )
      fail("invalid_winner");
    if (
      selector.kind === "portable-category" &&
      (original.categoryId === null ||
        selector.categoryIdSha256 !== archiveSha256(utf16Bytes(original.categoryId)))
    )
      fail("invalid_winner");
    if (
      winner.action[field] === undefined ||
      (winner.when.originFolder !== null && winner.when.originFolder !== original.originFolder) ||
      (winner.when.folder !== null && winner.when.folder !== original.folder)
    )
      fail("invalid_winner");
    const digest = archiveSha256(encodeArchiveMetadata(winner, 1024 * 1024)),
      prior = verified.get(winner.ordinal);
    if (prior !== undefined && prior !== digest) fail("invalid_winner");
    if (prior === undefined) {
      let selectorSha256: string;
      try {
        selectorSha256 = importMappingSelectorHash(source, winner.selector);
      } catch {
        fail("invalid_winner");
      }
      const belongs = await ports.hasSelector(
        source,
        Object.freeze(winner.selector),
        selectorSha256,
      );
      checkAbort(signal);
      if (!belongs) fail("selector_unproven");
      verified.set(winner.ordinal, digest);
    }
    ordinals[field] = winner.ordinal;
  }
  const state = { ...original },
    folder = winners.folder?.action.folder;
  if (folder?.kind === "set") {
    // The action was checked against ORIGINAL when above, never a preceding
    // folder action. Spam proof cannot be cleared by changing a folder.
    state.folder = folder.value;
    if (
      (state.spamVerdict === "spam" && !(["spam", "trash"] as string[]).includes(state.folder)) ||
      (state.folder === "spam" && (state.spamVerdict !== "spam" || state.originFolder !== "inbox"))
    )
      fail("unsafe_folder");
  }
  const category = winners.category?.action.category;
  if (category?.kind === "clear") {
    state.categoryId = null;
    state.confidence = null;
    state.classificationModel = null;
  } else if (category?.kind === "set") {
    const target = category.target;
    if (
      categoryDefinitionHash({
        name: target.name,
        description: target.description,
        color: target.color,
      }) !== target.definitionSha256
    )
      fail("category_changed");
    let current: ImportMappingCurrentCategory | null;
    try {
      current = await ports.readCategory(target.id);
    } catch {
      checkAbort(signal);
      fail("category_unavailable");
    }
    checkAbort(signal);
    if (!current || current.organizationId !== organizationId || current.id !== target.id)
      fail("category_changed");
    const checked = importMappingCategoryDefinition.safeParse({
      name: current.name,
      description: current.description,
      color: current.color,
    });
    if (
      !checked.success ||
      checked.data.name !== target.name ||
      checked.data.description !== target.description ||
      checked.data.color !== target.color ||
      categoryDefinitionHash(checked.data) !== target.definitionSha256
    )
      fail("category_changed");
    state.categoryId = target.id;
    state.confidence = null;
    state.classificationModel = null;
  }
  const unread = winners.unread?.action.unread,
    starred = winners.starred?.action.starred;
  if (unread && unread !== "preserve") state.unread = unread === "unread";
  if (starred && starred !== "preserve") state.starred = starred === "starred";
  return { mode: "project", state, winningOrdinals: ordinals };
}
