/** Durable reviewed configuration is distinct from a disposable ArchiveStore.
 * This coordinator supplies no network authority or provider verification.
 * Platform adapters must implement the atomic operations below before integration. */
import { z } from "zod";
import {
  IMPORT_MAPPING_LIMITS,
  importMappingSource,
  importMappingRoot,
  type ImportMappingRoot,
  type ImportMappingSource,
} from "./contracts/import-mapping.ts";
import {
  decodeImportMappingRoot,
  encodeImportMappingRoot,
  hashImportMappingRoot,
  verifyImportMappingManifest,
  type ImportMappingCatalogIndex,
} from "./import-mapping-manifest.ts";

export type ImportMappingStream = "catalog" | "rules";
export interface ImportMappingDraftHeader {
  source: ImportMappingSource;
  /** Increments on every new page. Exact page replay cannot change revision. */
  revision: number;
  /** Null while writing; non-null freezes all pages permanently. */
  rootBytes: Uint8Array | null;
}
export interface ImportMappingDraftStorage {
  /** Exclusive immutable scope/id/source declaration; different source conflicts.
   * A retired ID is permanently fenced by a durable tombstone or an equivalent
   * scope epoch: a delayed old runtime must never recreate a discarded draft. */
  begin(scope: string, id: string, source: ImportMappingSource): Promise<void>;
  /** Exclusive byte-exact replay only, even after seal. Never overwrite a page.
   * New pages require the same live writing parent in the same transaction. */
  insertPage(
    scope: string,
    id: string,
    stream: ImportMappingStream,
    index: number,
    bytes: Uint8Array,
  ): Promise<void>;
  readHeader(scope: string, id: string): Promise<ImportMappingDraftHeader | null>;
  /** Ordered bounded pages, with copies of committed bytes. No whole-draft array. */
  pages(scope: string, id: string, stream: ImportMappingStream): AsyncIterable<Uint8Array>;
  /** Atomic revision CAS plus immutable seal. False preserves concurrent work.
   * All input/output bytes are copies; close must never delete durable drafts. */
  seal(
    scope: string,
    id: string,
    expectedRevision: number,
    rootBytes: Uint8Array,
  ): Promise<boolean>;
  readReference(scope: string): Promise<string | null>;
  /** Atomic compare/exchange, not a separate read/write. Must only install a
   * canonical reference whose owned sealed root exists in the same storage. */
  compareExchangeReference(scope: string, expected: string | null, next: string): Promise<boolean>;
  /** One transaction: match the current exact reference and sealed root digest,
   * clear that reference and delete only that draft/pages, retaining its retired
   * identity fence. A peer wins untouched.
   * An absent reference AND draft is an idempotent success that still fences the
   * retired ID, including an intent whose first local receipt was unavailable. */
  retire(
    scope: string,
    id: string,
    rootSha256: string,
    expectedReference: string,
  ): Promise<boolean>;
}

export class ImportMappingDraftError extends Error {
  constructor(readonly code: "invalid" | "conflict" | "missing" | "aborted") {
    super(
      code === "conflict"
        ? "Import mapping changed in another review. Reopen the saved choices."
        : code === "missing"
          ? "Saved import mapping pages are unavailable. Review the original archive again."
          : code === "aborted"
            ? "Import mapping review was stopped."
            : "Saved import mapping is invalid or incomplete.",
    );
    this.name = "ImportMappingDraftError";
  }
}
const scopeSchema = z.string().min(1).max(512),
  idSchema = z.uuid(),
  referenceSchema = z
    .object({
      format: z.literal("senlo-import-mapping-recovery-v1"),
      scope: scopeSchema,
      draftId: idSchema,
      root: importMappingRoot,
    })
    .strict();
export const IMPORT_MAPPING_REFERENCE_UNITS = 8192;

export function encodeImportMappingRecovery(
  scope: string,
  draftId: string,
  root: ImportMappingRoot,
) {
  const checked = referenceSchema.parse({
      format: "senlo-import-mapping-recovery-v1",
      scope,
      draftId,
      root,
    }),
    value = JSON.stringify(checked);
  if (value.length > IMPORT_MAPPING_REFERENCE_UNITS) throw new ImportMappingDraftError("invalid");
  return value;
}
export function decodeImportMappingRecovery(value: string, scope: string) {
  if (typeof value !== "string" || value.length > IMPORT_MAPPING_REFERENCE_UNITS)
    throw new ImportMappingDraftError("invalid");
  const decoded = referenceSchema.parse(JSON.parse(value));
  if (
    decoded.scope !== scope ||
    encodeImportMappingRecovery(decoded.scope, decoded.draftId, decoded.root) !== value
  )
    throw new ImportMappingDraftError("invalid");
  return decoded;
}
export interface ImportMappingDraftOptions {
  signal?: AbortSignal;
  /** Fresh per verification; may be a leased disk index, never the durable store.
   * This prevents retaining a mailbox-sized catalog in coordinator memory. */
  createCatalogIndex(): Promise<ImportMappingCatalogIndex & { dispose(): Promise<void> }>;
  /** Current account/workspace/review generation. It conveys no server authority. */
  isCurrent?(): boolean;
}
function current(options: Pick<ImportMappingDraftOptions, "signal" | "isCurrent">) {
  if (options.signal?.aborted || options.isCurrent?.() === false)
    throw new ImportMappingDraftError("aborted");
}
function checkedHeader(
  header: ImportMappingDraftHeader | null,
  expectedSource: ImportMappingSource,
) {
  if (!header) throw new ImportMappingDraftError("missing");
  const source = importMappingSource.parse(header.source);
  if (
    source.kind !== expectedSource.kind ||
    source.rootSha256 !== expectedSource.rootSha256 ||
    !Number.isSafeInteger(header.revision) ||
    header.revision < 0 ||
    Object.is(header.revision, -0) ||
    (header.rootBytes !== null &&
      (!(header.rootBytes instanceof Uint8Array) ||
        header.rootBytes.byteLength > IMPORT_MAPPING_LIMITS.rootBytes))
  )
    throw new ImportMappingDraftError("invalid");
  return { source, revision: header.revision, rootBytes: header.rootBytes?.slice() ?? null };
}
async function verifyStored(
  storage: ImportMappingDraftStorage,
  scope: string,
  id: string,
  root: ImportMappingRoot,
  options: ImportMappingDraftOptions,
) {
  current(options);
  const index = await options.createCatalogIndex();
  try {
    current(options);
    async function* pages(stream: ImportMappingStream) {
      for await (const bytes of storage.pages(scope, id, stream)) {
        current(options);
        yield bytes;
        current(options);
      }
      current(options);
    }
    await verifyImportMappingManifest(
      root,
      { catalog: pages("catalog"), rules: pages("rules") },
      { signal: options.signal, catalogIndex: index },
    );
    current(options);
  } finally {
    await index.dispose();
  }
  current(options);
}
function equalRoot(bytes: Uint8Array | null, root: ImportMappingRoot) {
  if (
    !bytes ||
    hashImportMappingRoot(decodeImportMappingRoot(bytes)) !== hashImportMappingRoot(root)
  )
    throw new ImportMappingDraftError("invalid");
}

/** Persist every page, independently re-read/verify, seal by revision CAS and
 * read back the canonical reference before returning. Any failure blocks the
 * caller from treating this as ready for a first network mutation. Orphaned
 * local pages are retained; an error must never delete a peer's current draft. */
export async function saveImportMappingDraft(
  storage: ImportMappingDraftStorage,
  input: {
    scope: string;
    draftId: string;
    root: ImportMappingRoot;
    expectedReference: string | null;
    catalog: AsyncIterable<Uint8Array>;
    rules: AsyncIterable<Uint8Array>;
  },
  options: ImportMappingDraftOptions,
) {
  const scope = scopeSchema.parse(input.scope),
    id = idSchema.parse(input.draftId),
    root = importMappingRoot.parse(input.root),
    expectedReference = input.expectedReference,
    reference = encodeImportMappingRecovery(scope, id, root);
  current(options);
  if (expectedReference !== null) decodeImportMappingRecovery(expectedReference, scope);
  await storage.begin(scope, id, root.source);
  current(options);
  for (const stream of ["catalog", "rules"] as const) {
    let ordinal = 0,
      bytesTotal = 0;
    for await (const bytes of input[stream]) {
      current(options);
      if (
        !(bytes instanceof Uint8Array) ||
        bytes.byteLength > IMPORT_MAPPING_LIMITS.pageBytes ||
        ordinal >= root[stream].pages ||
        bytesTotal + bytes.byteLength > root[stream].bytes
      )
        throw new ImportMappingDraftError("invalid");
      bytesTotal += bytes.byteLength;
      await storage.insertPage(scope, id, stream, ordinal++, bytes.slice());
      current(options);
    }
  }
  const before = checkedHeader(await storage.readHeader(scope, id), root.source);
  current(options);
  if (before.rootBytes) equalRoot(before.rootBytes, root);
  await verifyStored(storage, scope, id, root, options);
  if (!before.rootBytes) {
    const sealed = await storage.seal(scope, id, before.revision, encodeImportMappingRoot(root));
    current(options);
    if (!sealed) throw new ImportMappingDraftError("conflict");
  }
  const after = checkedHeader(await storage.readHeader(scope, id), root.source);
  current(options);
  equalRoot(after.rootBytes, root);
  if (before.revision !== after.revision) throw new ImportMappingDraftError("conflict");
  const adopted = await storage.compareExchangeReference(scope, expectedReference, reference);
  current(options);
  if (!adopted) throw new ImportMappingDraftError("conflict");
  if ((await storage.readReference(scope)) !== reference)
    throw new ImportMappingDraftError("conflict");
  current(options);
  return { draftId: id, root, reference };
}

/** Opening/relaunch is read-only. A local seal proves complete saved choices,
 * never selector membership in retained provider evidence or current category
 * ownership. The future server publication protocol must establish those. */
export async function readImportMappingDraft(
  storage: ImportMappingDraftStorage,
  scope: string,
  options: ImportMappingDraftOptions,
) {
  scopeSchema.parse(scope);
  current(options);
  const reference = await storage.readReference(scope);
  current(options);
  if (reference === null) return null;
  const decoded = decodeImportMappingRecovery(reference, scope),
    header = checkedHeader(await storage.readHeader(scope, decoded.draftId), decoded.root.source);
  current(options);
  equalRoot(header.rootBytes, decoded.root);
  await verifyStored(storage, scope, decoded.draftId, decoded.root, options);
  const after = checkedHeader(
    await storage.readHeader(scope, decoded.draftId),
    decoded.root.source,
  );
  current(options);
  equalRoot(after.rootBytes, decoded.root);
  if (header.revision !== after.revision || (await storage.readReference(scope)) !== reference)
    throw new ImportMappingDraftError("conflict");
  current(options);
  return { draftId: decoded.draftId, root: decoded.root, reference };
}

/** Read an exact sealed historical declaration without changing the owner's
 * current reference. Publication recovery supplies the immutable review/root/source
 * identity; another current or pending draft remains untouched. */
export async function readImportMappingDraftByIdentity(
  storage: ImportMappingDraftStorage,
  input: { scope: string; draftId: string; rootSha256: string; source: ImportMappingSource },
  options: ImportMappingDraftOptions,
) {
  const scope = scopeSchema.parse(input.scope),
    id = idSchema.parse(input.draftId),
    digest = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(input.rootSha256),
    source = importMappingSource.parse(input.source);
  current(options);
  const before = checkedHeader(await storage.readHeader(scope, id), source);
  current(options);
  if (!before.rootBytes) throw new ImportMappingDraftError("missing");
  const root = decodeImportMappingRoot(before.rootBytes);
  if (
    hashImportMappingRoot(root) !== digest ||
    root.source.kind !== source.kind ||
    root.source.rootSha256 !== source.rootSha256
  )
    throw new ImportMappingDraftError("conflict");
  await verifyStored(storage, scope, id, root, options);
  const after = checkedHeader(await storage.readHeader(scope, id), source);
  current(options);
  equalRoot(after.rootBytes, root);
  if (before.revision !== after.revision) throw new ImportMappingDraftError("conflict");
  return {
    draftId: id,
    root,
    reference: encodeImportMappingRecovery(scope, id, root),
    revision: before.revision,
  };
}

/** Retiring a declaration must not follow a mere source-create receipt. Keep
 * choices until complete verified server recovery or explicit user discard. */
export async function retireImportMappingDraft(
  storage: ImportMappingDraftStorage,
  scope: string,
  expectedReference: string,
  options: Pick<ImportMappingDraftOptions, "signal" | "isCurrent"> = {},
) {
  const decoded = decodeImportMappingRecovery(expectedReference, scope);
  current(options);
  const retired = await storage.retire(
    scope,
    decoded.draftId,
    hashImportMappingRoot(decoded.root),
    expectedReference,
  );
  current(options);
  return retired;
}
