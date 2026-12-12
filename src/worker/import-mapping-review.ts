/** Owned immutable declarations. Retention is not source-selector/category proof
 * and neither 'declared' nor any receipt here can create an import publication. */
import { Buffer } from "node:buffer";
import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  IMPORT_MAPPING_LIMITS,
  IMPORT_MAPPING_ZERO_HASH,
  type ImportMappingRoot,
} from "../core/contracts/import-mapping.ts";
import { importMappingReviewReceipt } from "../core/contracts/import-mapping-review.ts";
import {
  decodeImportMappingPage,
  decodeImportMappingRoot,
  encodeImportMappingRoot,
  hashImportMappingPage,
  hashImportMappingRoot,
} from "../core/import-mapping-manifest.ts";
import {
  importMappingReview,
  importMappingPage,
  mailSourceJob,
  mailbox,
} from "./db/schema/index.ts";
import { createDb } from "./db/client.ts";
import { readOwnedMappingSource } from "./import-mapping-source-proof.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";

type Review = typeof importMappingReview.$inferSelect;
type Stream = "catalog" | "rules";
const missing = () => new HTTPException(404, { message: "Mapping review or page not found." }),
  invalid = () => new HTTPException(422, { message: "Mapping declaration or page is invalid." }),
  conflict = () =>
    new HTTPException(409, {
      message: "Mapping review changed or is incomplete. Refresh this same review.",
    });
const pageId = (id: string, stream: Stream, index: number) => `${id}:${stream}:${index}`;
function receipt(row: Review) {
  const root = decodeImportMappingRoot(row.root);
  if (hashImportMappingRoot(root) !== row.rootSha256) throw conflict();
  return importMappingReviewReceipt.parse({
    id: row.id,
    sourceJournalId: row.sourceJournalId,
    root,
    rootSha256: row.rootSha256,
    state: row.state,
    revision: row.revision,
    createdAt: row.createdAt,
    catalog: {
      pages: row.catalogPages,
      records: row.catalogRecords,
      bytes: row.catalogBytes,
      chainSha256: row.catalogChain,
    },
    rules: {
      pages: row.rulesPages,
      records: row.rulesRecords,
      bytes: row.rulesBytes,
      chainSha256: row.rulesChain,
    },
  });
}
export async function ownedMappingReview(env: AppBindings, org: string, id: string) {
  assertLiveService(env);
  const [row] = await createDb(env.DB)
    .select({ review: importMappingReview })
    .from(importMappingReview)
    .innerJoin(
      mailSourceJob,
      and(
        eq(mailSourceJob.id, importMappingReview.sourceJournalId),
        eq(mailSourceJob.organizationId, org),
      ),
    )
    .innerJoin(
      mailbox,
      and(eq(mailbox.id, mailSourceJob.mailboxId), eq(mailbox.organizationId, org)),
    )
    .where(and(eq(importMappingReview.id, id), eq(importMappingReview.organizationId, org)))
    .limit(1);
  if (!row) throw missing();
  return row.review;
}
async function declare(
  env: AppBindings,
  org: string,
  sourceId: string,
  id: string,
  value: ImportMappingRoot,
  retired: boolean,
) {
  assertLiveService(env);
  let bytes: Uint8Array, root: ImportMappingRoot;
  try {
    bytes = encodeImportMappingRoot(value);
    root = decodeImportMappingRoot(bytes);
  } catch {
    throw invalid();
  }
  const { job: source } = await readOwnedMappingSource(env, org, sourceId, root.source),
    rootSha256 = hashImportMappingRoot(root),
    complete = root.catalog.pages === 0 && root.rules.pages === 0;
  // Source eligibility/root is checked again inside the insert. The declaration
  // has no server publication approval, even when all its byte chains are present.
  await env.DB.prepare(`INSERT INTO import_mapping_review
    (id,organization_id,source_journal_id,root,root_sha256,state,catalog_chain,rules_chain,created_at)
    SELECT ?,?,?,?,?,?,?,?,? FROM mail_source_job s JOIN mailbox b ON b.id=s.mailbox_id AND b.organization_id=s.organization_id
    WHERE s.id=? AND s.organization_id=? AND s.root=? AND s.state='source_verified' AND s.items_state='verified'
    AND s.verified_files=? AND s.verified_bytes=? AND s.inventory_hash=? AND s.verified_items=? AND s.ready_items=? AND s.rejected_items=? AND s.items_hash=?
    ON CONFLICT(id) DO NOTHING`)
    .bind(
      id,
      org,
      sourceId,
      Uint8Array.from(bytes).buffer,
      rootSha256,
      retired ? "retired" : complete ? "declared" : "uploading",
      IMPORT_MAPPING_ZERO_HASH,
      IMPORT_MAPPING_ZERO_HASH,
      new Date().toISOString(),
      sourceId,
      org,
      source.root,
      source.verifiedFiles,
      source.verifiedBytes,
      source.inventoryHash,
      source.verifiedItems,
      source.readyItems,
      source.rejectedItems,
      source.itemsHash,
    )
    .run();
  const row = await ownedMappingReview(env, org, id);
  if (
    row.sourceJournalId !== sourceId ||
    row.rootSha256 !== rootSha256 ||
    !Buffer.from(bytes).equals(row.root)
  )
    throw conflict();
  return row;
}
export async function beginMappingReview(
  env: AppBindings,
  org: string,
  sourceId: string,
  id: string,
  root: ImportMappingRoot,
) {
  const row = await declare(env, org, sourceId, id, root, false);
  if (row.state === "retired") throw conflict();
  return receipt(row);
}
export async function readMappingReview(env: AppBindings, org: string, id: string) {
  return receipt(await ownedMappingReview(env, org, id));
}
async function storedPage(
  env: AppBindings,
  org: string,
  id: string,
  stream: Stream,
  index: number,
) {
  const [page] = await createDb(env.DB)
    .select()
    .from(importMappingPage)
    .where(
      and(
        eq(importMappingPage.organizationId, org),
        eq(importMappingPage.reviewId, id),
        eq(importMappingPage.stream, stream),
        eq(importMappingPage.index, index),
      ),
    )
    .limit(1);
  return page;
}
function pageBytes(value: string) {
  if (
    typeof value !== "string" ||
    value.length > 4 * Math.ceil(IMPORT_MAPPING_LIMITS.pageBytes / 3)
  )
    throw invalid();
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > IMPORT_MAPPING_LIMITS.pageBytes || bytes.toString("base64") !== value)
    throw invalid();
  return bytes;
}
export async function readMappingPage(
  env: AppBindings,
  org: string,
  id: string,
  stream: Stream,
  index: number,
) {
  const review = await ownedMappingReview(env, org, id);
  if (review.state === "retired") throw missing();
  const page = await storedPage(env, org, id, stream, index);
  if (!page) throw missing();
  if (hashImportMappingPage(page.bytes) !== page.sha256) throw conflict();
  return { bytes: page.bytes.toString("base64"), sha256: page.sha256 };
}
export async function putMappingPage(
  env: AppBindings,
  org: string,
  id: string,
  stream: Stream,
  index: number,
  encoded: string,
) {
  const row = await ownedMappingReview(env, org, id),
    root = receipt(row).root;
  if (row.state === "retired") throw conflict();
  let bytes: Buffer, page: ReturnType<typeof decodeImportMappingPage>, sha256: string;
  try {
    bytes = pageBytes(encoded);
    page = decodeImportMappingPage(bytes);
    sha256 = hashImportMappingPage(bytes);
  } catch {
    throw invalid();
  }
  if (page.stream !== stream || page.index !== index) throw invalid();
  const prior = await storedPage(env, org, id, stream, index);
  if (prior) {
    if (prior.sha256 !== sha256 || !prior.bytes.equals(bytes)) throw conflict();
    return receipt(row);
  }
  const received = receipt(row)[stream],
    expected = root[stream],
    next = {
      pages: received.pages + 1,
      records: received.records + page.records.length,
      bytes: received.bytes + bytes.length,
      chainSha256: sha256,
    };
  if (
    row.state !== "uploading" ||
    index !== received.pages ||
    page.firstOrdinal !== received.records ||
    page.previousSha256 !== received.chainSha256 ||
    next.pages > expected.pages ||
    next.records > expected.records ||
    next.bytes > expected.bytes ||
    (next.pages === expected.pages &&
      (next.records !== expected.records ||
        next.bytes !== expected.bytes ||
        next.chainSha256 !== expected.chainSha256)) ||
    (next.pages < expected.pages &&
      (next.records >= expected.records || next.bytes >= expected.bytes))
  )
    throw conflict();
  const other: Stream = stream === "catalog" ? "rules" : "catalog",
    otherProgress = receipt(row)[other],
    allPresent = next.pages === expected.pages && otherProgress.pages === root[other].pages,
    revision = row.revision + 1;
  if (!Number.isSafeInteger(revision)) throw conflict();
  // Names come only from the fixed two-value server enum; all data uses binds.
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO import_mapping_page (id,organization_id,review_id,stream,page_index,bytes,sha256,inserted_revision)
      SELECT ?,?,?,?,?,?,?,? FROM import_mapping_review WHERE id=? AND organization_id=? AND state='uploading' AND revision=? AND root_sha256=?
      ON CONFLICT DO NOTHING`).bind(
      pageId(id, stream, index),
      org,
      id,
      stream,
      index,
      Uint8Array.from(bytes).buffer,
      sha256,
      revision,
      id,
      org,
      row.revision,
      row.rootSha256,
    ),
    env.DB.prepare(`UPDATE import_mapping_review SET ${stream}_pages=?,${stream}_records=?,${stream}_bytes=?,${stream}_chain=?,revision=?,state=?
      WHERE id=? AND organization_id=? AND state='uploading' AND revision=? AND root_sha256=? AND EXISTS(
        SELECT 1 FROM import_mapping_page WHERE id=? AND organization_id=? AND review_id=? AND inserted_revision=? AND sha256=?)`).bind(
      next.pages,
      next.records,
      next.bytes,
      sha256,
      revision,
      allPresent ? "declared" : "uploading",
      id,
      org,
      row.revision,
      row.rootSha256,
      pageId(id, stream, index),
      org,
      id,
      revision,
      sha256,
    ),
  ]);
  const saved = await ownedMappingReview(env, org, id),
    savedPage = await storedPage(env, org, id, stream, index);
  if (
    saved.state === "retired" ||
    !savedPage ||
    savedPage.sha256 !== sha256 ||
    !savedPage.bytes.equals(bytes)
  )
    throw conflict();
  return receipt(saved);
}
export async function retireMappingReview(
  env: AppBindings,
  org: string,
  sourceId: string,
  id: string,
  root: ImportMappingRoot,
) {
  const row = await declare(env, org, sourceId, id, root, true);
  await env.DB.batch([
    env.DB.prepare(`UPDATE import_mapping_review SET state='retired',revision=revision+1,
      verification_state='pending',verification_revision=verification_revision+1,verification_cursor=NULL,
      catalog_pages=0,catalog_records=0,catalog_bytes=0,catalog_chain=?,rules_pages=0,rules_records=0,rules_bytes=0,rules_chain=?
      WHERE id=? AND organization_id=? AND source_journal_id=? AND root_sha256=? AND state!='retired'
      AND NOT EXISTS(SELECT 1 FROM mail_import_job j WHERE j.organization_id=import_mapping_review.organization_id AND j.mapping_review_id=import_mapping_review.id)`).bind(
      IMPORT_MAPPING_ZERO_HASH,
      IMPORT_MAPPING_ZERO_HASH,
      id,
      org,
      sourceId,
      row.rootSha256,
    ),
    env.DB.prepare(`DELETE FROM import_mapping_index WHERE review_id=? AND organization_id=? AND EXISTS(
      SELECT 1 FROM import_mapping_review WHERE id=? AND organization_id=? AND source_journal_id=? AND root_sha256=? AND state='retired')`).bind(
      id,
      org,
      id,
      org,
      sourceId,
      row.rootSha256,
    ),
    env.DB.prepare(`DELETE FROM import_mapping_page WHERE review_id=? AND organization_id=? AND EXISTS(
      SELECT 1 FROM import_mapping_review WHERE id=? AND organization_id=? AND source_journal_id=? AND root_sha256=? AND state='retired')`).bind(
      id,
      org,
      id,
      org,
      sourceId,
      row.rootSha256,
    ),
  ]);
  const saved = await ownedMappingReview(env, org, id);
  if (saved.state !== "retired") throw conflict();
  return receipt(saved);
}
