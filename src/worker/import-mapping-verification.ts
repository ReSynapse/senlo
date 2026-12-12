/** Explicit owned verification. A verified immutable index still never imports
 * mail; current category guards and reviewed publication remain separate. */
import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { ZodError } from "zod";
import { ProtonLabelStreamError } from "../core/proton-label-stream.ts";
import { ProtonMetadataStreamError } from "../core/proton-metadata-stream.ts";
import type { ImportMappingVerificationReceipt } from "../core/contracts/import-mapping-verification.ts";
import { archiveSha256 } from "../core/archive-hash.ts";
import { decodeArchiveMetadata, utf16Bytes } from "../core/archive-metadata.ts";
import {
  type ImportMappingCatalogRecord,
  type ImportMappingCategoryTarget,
  IMPORT_MAPPING_LIMITS,
} from "../core/contracts/import-mapping.ts";
import {
  beginImportMappingProvider,
  decodeImportMappingProviderCursor,
  encodeImportMappingProviderCursor,
  stepImportMappingProvider,
  ImportMappingProviderError,
} from "../core/import-mapping-provider.ts";
import {
  beginImportMappingSemantics,
  decodeImportMappingSemanticsCursor,
  encodeImportMappingSemanticsCursor,
  stepImportMappingSemantics,
  ImportMappingSemanticsError,
} from "../core/import-mapping-semantics.ts";
import { hashImportMappingPage, categoryDefinitionHash } from "../core/import-mapping-manifest.ts";
import { createDb } from "./db/client.ts";
import { category, importMappingPage } from "./db/schema/index.ts";
import {
  openMappingVerification,
  readMappingVerificationEntry,
  commitMappingVerificationStep,
  finishMappingVerification,
  initializeMappingVerification,
  type MappingVerificationContext,
} from "./import-mapping-verification-store.ts";
import { createMappingProviderPorts } from "./import-mapping-provider-ports.ts";
import { proveMappingSourceContainer } from "./import-mapping-source-proof.ts";
import type { AppBindings } from "./env.ts";

/** Version-one server replay policy. Never take these budgets from a client. */
export const MAPPING_PROVIDER_STEP_BYTES = 16384;
export const MAPPING_PROVIDER_STACK_OPS = 2;
const conflict = () =>
  new HTTPException(409, {
    message: "Mapping verification or a selected category changed. Refresh this same review.",
  });
const invalid = () =>
  new HTTPException(422, { message: "Mapping choices do not match the complete original source." });
function active(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error("Mapping verification stopped."), { name: "AbortError" });
}
function cursor(context: MappingVerificationContext) {
  if (!context.review.verificationCursor)
    return {
      kind: "provider" as const,
      value: beginImportMappingProvider(context.source.root, context.binding),
    };
  const bytes = context.review.verificationCursor;
  const header = decodeArchiveMetadata(bytes, IMPORT_MAPPING_LIMITS.pageBytes) as {
    format?: unknown;
  };
  if (header?.format === "senlo-import-mapping-provider-v1") {
    if (context.review.verificationState === "verified") throw conflict();
    return {
      kind: "provider" as const,
      value: decodeImportMappingProviderCursor(bytes, context.source.root, context.binding),
    };
  }
  const value = decodeImportMappingSemanticsCursor(bytes, context.root, context.binding);
  if (context.review.verificationState === "verified" && value.phase !== "done") throw conflict();
  return { kind: "semantic" as const, value };
}
function receipt(context: MappingVerificationContext): ImportMappingVerificationReceipt {
  const state = cursor(context),
    semantic = state.kind === "semantic" ? state.value : null;
  return {
    id: context.review.id,
    sourceJournalId: context.review.sourceJournalId,
    rootSha256: context.review.rootSha256,
    revision: context.review.verificationRevision,
    state: context.review.verificationState,
    phase:
      state.kind === "provider"
        ? "provider"
        : state.value.phase === "done"
          ? context.review.verificationState === "verified"
            ? "complete"
            : "finalize"
          : state.value.phase,
    sourceItems: state.kind === "provider" ? state.value.ordinal : context.source.root.totalCount,
    catalogRecords: semantic
      ? semantic.catalog.records + (semantic.phase === "catalog" ? semantic.recordOffset : 0)
      : 0,
    ruleRecords: semantic
      ? semantic.rules.records + (semantic.phase === "rules" ? semantic.recordOffset : 0)
      : 0,
  };
}
export async function readMappingVerification(env: AppBindings, org: string, id: string) {
  const context = await openMappingVerification(env, org, id);
  try {
    return receipt(context);
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw conflict();
  }
}
async function declaredPage(
  env: AppBindings,
  context: MappingVerificationContext,
  stream: "catalog" | "rules",
  index: number,
) {
  const [page] = await createDb(env.DB)
    .select()
    .from(importMappingPage)
    .where(
      and(
        eq(importMappingPage.organizationId, context.binding.organizationId),
        eq(importMappingPage.reviewId, context.binding.reviewId),
        eq(importMappingPage.stream, stream),
        eq(importMappingPage.index, index),
      ),
    )
    .limit(1);
  if (!page) return null;
  if (
    page.insertedRevision > context.review.revision ||
    page.insertedRevision < 1 ||
    hashImportMappingPage(page.bytes) !== page.sha256
  )
    throw conflict();
  return Uint8Array.from(page.bytes);
}
async function proveCatalog(
  env: AppBindings,
  context: MappingVerificationContext,
  record: ImportMappingCatalogRecord,
) {
  const b = context.binding,
    s = record.selector,
    w = record.witness;
  if (s.kind === "source-container") {
    if (
      !(await proveMappingSourceContainer(
        env,
        b.organizationId,
        b.sourceJournalId,
        context.root.source,
        record,
      ))
    )
      throw invalid();
    return;
  }
  if (s.kind === "source-folder-group") {
    const row = await readMappingVerificationEntry(
      env,
      context,
      "group",
      s.originFolder + "/" + s.folder,
    );
    if (
      !row ||
      row.entry.kind !== "group" ||
      row.entry.value.originFolder !== s.originFolder ||
      row.entry.value.folder !== s.folder
    )
      throw invalid();
    return;
  }
  if (
    s.kind !== "proton-label-id" ||
    context.source.root.source !== "proton" ||
    context.source.root.labels?.sha256 !== s.labelsSha256 ||
    !w ||
    !("labelId" in w)
  )
    throw invalid();
  const key = archiveSha256(utf16Bytes(w.labelId)),
    definition = await readMappingVerificationEntry(env, context, "label-definition", key);
  if (definition) {
    if (definition.entry.kind !== "label-definition") throw conflict();
    const label = definition.entry.value.label;
    if (
      label.ID !== w.labelId ||
      label.Name !== w.name ||
      (label.ParentID ?? null) !== w.parentId ||
      (label.Path ?? null) !== w.path
    )
      throw invalid();
  } else {
    const used = await readMappingVerificationEntry(env, context, "label-used", key);
    if (
      !used ||
      used.entry.kind !== "label-used" ||
      used.entry.value.labelId !== w.labelId ||
      w.name !== null ||
      w.parentId !== null ||
      w.path !== null
    )
      throw invalid();
  }
}
async function proveCategory(
  env: AppBindings,
  context: MappingVerificationContext,
  target: ImportMappingCategoryTarget,
) {
  const [row] = await createDb(env.DB)
    .select()
    .from(category)
    .where(
      and(eq(category.organizationId, context.binding.organizationId), eq(category.id, target.id)),
    )
    .limit(1);
  if (
    !row ||
    row.name !== target.name ||
    row.description !== target.description ||
    row.color !== target.color ||
    categoryDefinitionHash({ name: row.name, description: row.description, color: row.color }) !==
      target.definitionSha256
  )
    throw conflict();
}
export async function stepMappingVerification(
  env: AppBindings,
  org: string,
  id: string,
  input: { rootSha256: string; expectedRevision: number },
  options: { signal?: AbortSignal } = {},
) {
  const expected = { ...input },
    signal = options.signal;
  active(signal);
  const context = await openMappingVerification(env, org, id);
  active(signal);
  if (
    context.review.rootSha256 !== expected.rootSha256 ||
    context.review.verificationRevision !== expected.expectedRevision
  )
    throw conflict();
  if (context.review.verificationState === "verified") return receipt(context);
  if (context.review.verificationState === "pending")
    return receipt(await initializeMappingVerification(env, context));
  try {
    const state = cursor(context);
    if (state.kind === "provider") {
      const result = await stepImportMappingProvider(
        context.source.root,
        context.binding,
        state.value,
        createMappingProviderPorts(env, context, signal),
        { maxBytes: MAPPING_PROVIDER_STEP_BYTES, maxStackOps: MAPPING_PROVIDER_STACK_OPS, signal },
      );
      active(signal);
      const bytes = result.done
        ? encodeImportMappingSemanticsCursor(
            beginImportMappingSemantics(context.root, context.binding),
          )
        : encodeImportMappingProviderCursor(result.cursor);
      return receipt(
        await commitMappingVerificationStep(env, context, {
          cursor: bytes,
          entries: result.entries,
          ...(result.discardMetadataItemId
            ? { discardMetadataItemId: result.discardMetadataItemId }
            : {}),
        }),
      );
    }
    if (state.value.phase === "done") return receipt(await finishMappingVerification(env, context));
    const result = await stepImportMappingSemantics(
      context.root,
      context.binding,
      state.value,
      {
        readPage: (stream, index) => declaredPage(env, context, stream, index),
        proveCatalog: (record) => proveCatalog(env, context, record),
        async readCatalog(key) {
          const row = await readMappingVerificationEntry(env, context, "catalog", key);
          if (!row) return null;
          if (row.entry.kind !== "catalog") throw conflict();
          return row.entry;
        },
        proveCategory: (target) => proveCategory(env, context, target),
      },
      { signal },
    );
    active(signal);
    return receipt(
      await commitMappingVerificationStep(env, context, {
        cursor: encodeImportMappingSemanticsCursor(result.cursor),
        entries: result.entries,
      }),
    );
  } catch (error) {
    if (error instanceof HTTPException || (error instanceof Error && error.name === "AbortError"))
      throw error;
    if (
      error instanceof ImportMappingProviderError ||
      error instanceof ImportMappingSemanticsError
    ) {
      if (error.code === "changed") throw conflict();
    }
    if (error instanceof ProtonLabelStreamError || error instanceof ProtonMetadataStreamError) {
      if (error.code !== "invalid") throw conflict();
      throw invalid();
    }
    if (
      error instanceof ImportMappingProviderError ||
      error instanceof ImportMappingSemanticsError ||
      error instanceof ZodError
    )
      throw invalid();
    throw error;
  }
}
