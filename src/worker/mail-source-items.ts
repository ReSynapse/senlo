/** Source-item retention/accounting only. No mail/provider/automation port. */
import { assertStorageAvailable } from "./storage-quota.ts";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import * as c from "../core/contracts/mail-source-items.ts";
import { sourceImportRoot } from "../core/contracts/mail-source-import.ts";
import {
  SOURCE_PLAN_LIMITS,
  sourcePlanRecord,
  type SourcePlanRecord,
} from "../core/mail-source-record.ts";
import { archiveSha256 } from "../core/archive-hash.ts";
import { archivePathKey } from "../core/archive-selection.ts";
import { decodeArchiveMetadata, encodeArchiveMetadata } from "../core/archive-metadata.ts";
import { ARCHIVE_V2_INVENTORY_START, archiveV2InventoryNext } from "../core/portable-v2-state.ts";
import { createDb } from "./db/client.ts";
import { mailSourceItem, mailSourceFile, mailSourceJob } from "./db/schema/index.ts";
import { fileBucket } from "./attachments.ts";
import { workspaceObject } from "./object-encryption.ts";
import { ownedSourceJob } from "./mail-source-import.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";
type Item = typeof mailSourceItem.$inferSelect;
const missing = () => new HTTPException(404, { message: "Source item not found." }),
  conflict = () =>
    new HTTPException(409, {
      message:
        "Source item progress changed or is incomplete. Refresh and explicitly resume the same journal.",
    }),
  invalid = () =>
    new HTTPException(422, {
      message: "Source record, retained file references or item accounting are inconsistent.",
    }),
  unavailable = () =>
    new HTTPException(503, {
      message:
        "Source record bytes or progress could not be confirmed. The journal is retained for explicit resume.",
    });
export const sourceItemChunkKey = (id: string, index: number) => `mail-source-item/${id}/${index}`;
const input = (item: Item) =>
  c.sourceItemInput.parse({
    ordinal: item.ordinal,
    sourceKey: item.sourceKey,
    size: item.size,
    sha256: item.sha256,
    chunks: JSON.parse(item.chunks),
  });
const receipt = (item: Item) =>
  c.sourceItemReceipt.parse({
    ...input(item),
    id: item.id,
    state: item.state,
    receivedChunks: input(item).chunks.flatMap((_, index) =>
      Math.floor(item.receivedMask / 2 ** index) % 2 ? [index] : [],
    ),
    preview: item.preview ? JSON.parse(item.preview) : null,
  });
const progress = (job: typeof mailSourceJob.$inferSelect) =>
  c.sourceItemProgress.parse({
    state: job.itemsState,
    verifiedCount: job.verifiedItems,
    readyCount: job.readyItems,
    rejectedCount: job.rejectedItems,
  });
async function context(env: AppBindings, org: string, jobId: string, itemId: string) {
  const job = await ownedSourceJob(env, org, jobId),
    db = createDb(env.DB),
    [item] = await db
      .select()
      .from(mailSourceItem)
      .where(
        and(
          eq(mailSourceItem.id, itemId),
          eq(mailSourceItem.jobId, jobId),
          eq(mailSourceItem.organizationId, org),
        ),
      )
      .limit(1);
  if (!item) throw missing();
  return { job, db, item };
}
export async function registerSourceItem(
  env: AppBindings,
  org: string,
  jobId: string,
  declaration: c.SourceItemInput,
) {
  const job = await ownedSourceJob(env, org, jobId),
    root = sourceImportRoot.parse(JSON.parse(job.root)),
    db = createDb(env.DB);
  if (declaration.ordinal >= root.totalCount) throw invalid();
  let failed = false;
  try {
    await db.run(sql`INSERT INTO mail_source_item(id,organization_id,job_id,ordinal,source_key,size,sha256,chunks,received_mask,state,created_at)
      SELECT ${crypto.randomUUID()},${org},${jobId},${declaration.ordinal},${declaration.sourceKey},${declaration.size},${declaration.sha256},${JSON.stringify(declaration.chunks)},0,'staging',${new Date().toISOString()}
      WHERE EXISTS(SELECT 1 FROM mail_source_job j JOIN mailbox b ON b.id=j.mailbox_id AND b.organization_id=j.organization_id WHERE j.id=${jobId} AND j.organization_id=${org} AND j.state='source_verified' AND j.items_state!='verified') ON CONFLICT DO NOTHING`);
  } catch {
    failed = true;
  }
  const [item] = await db
    .select()
    .from(mailSourceItem)
    .where(
      and(
        eq(mailSourceItem.organizationId, org),
        eq(mailSourceItem.jobId, jobId),
        eq(mailSourceItem.ordinal, declaration.ordinal),
      ),
    )
    .limit(1);
  if (!item) throw failed ? unavailable() : conflict();
  if (JSON.stringify(input(item)) !== JSON.stringify(declaration)) throw conflict();
  return receipt(item);
}
export async function describeSourceItem(
  env: AppBindings,
  org: string,
  jobId: string,
  itemId: string,
) {
  return receipt((await context(env, org, jobId, itemId)).item);
}
export async function listSourceItems(
  env: AppBindings,
  org: string,
  jobId: string,
  after?: number,
) {
  await ownedSourceJob(env, org, jobId);
  const items = await createDb(env.DB)
    .select()
    .from(mailSourceItem)
    .where(
      and(
        eq(mailSourceItem.organizationId, org),
        eq(mailSourceItem.jobId, jobId),
        after === undefined ? undefined : gt(mailSourceItem.ordinal, after),
      ),
    )
    .orderBy(asc(mailSourceItem.ordinal))
    .limit(6);
  return {
    items: items.slice(0, 5).map(receipt),
    nextOrdinal: items.length > 5 ? items[4]!.ordinal : null,
  };
}
async function chunkBytes(env: AppBindings, item: Item, index: number) {
  const expected = input(item).chunks[index];
  if (!expected || Math.floor(item.receivedMask / 2 ** index) % 2 !== 1) throw conflict();
  const object = await fileBucket(env).get(sourceItemChunkKey(item.id, index));
  if (!object || object.size !== expected.size) throw unavailable();
  const bytes = new Uint8Array(await object.arrayBuffer());
  assertLiveService(env);
  if (bytes.length !== expected.size || archiveSha256(bytes) !== expected.sha256)
    throw unavailable();
  return bytes;
}
export async function downloadSourceItemChunk(
  env: AppBindings,
  org: string,
  jobId: string,
  itemId: string,
  index: number,
) {
  return chunkBytes(env, (await context(env, org, jobId, itemId)).item, index);
}
export async function uploadSourceItemChunk(
  env: AppBindings,
  org: string,
  jobId: string,
  itemId: string,
  index: number,
  bytes: Uint8Array,
) {
  const ctx = await context(env, org, jobId, itemId),
    expected = input(ctx.item).chunks[index];
  if (!expected || expected.size !== bytes.length || archiveSha256(bytes) !== expected.sha256)
    throw invalid();
  if (ctx.item.state === "verified" || ctx.job.itemsState === "verified") {
    await chunkBytes(env, ctx.item, index);
    return receipt(ctx.item);
  }
  if (ctx.job.state !== "source_verified") throw conflict();
  await assertStorageAvailable(env, org, bytes.length);
  const bucket = fileBucket(env),
    key = sourceItemChunkKey(itemId, index);
  try {
    const previous = await bucket.head(key);
    assertLiveService(env);
    await bucket.put(key, new Uint8Array(bytes), {
      sha256: expected.sha256,
      onlyIf: previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: "*" },
      customMetadata: workspaceObject(org),
    });
  } catch {
    /* Only actual retained bytes can authorize a receipt. */
  }
  await chunkBytes(env, { ...ctx.item, receivedMask: ctx.item.receivedMask | (2 ** index) }, index);
  let failed = false;
  try {
    assertLiveService(env);
    await ctx.db
      .run(sql`UPDATE mail_source_item SET received_mask=received_mask | ${2 ** index} WHERE id=${itemId} AND job_id=${jobId} AND organization_id=${org} AND state='staging'
      AND EXISTS(SELECT 1 FROM mail_source_job WHERE id=${jobId} AND organization_id=${org} AND state='source_verified' AND items_state!='verified')`);
  } catch {
    failed = true;
  }
  const current = (await context(env, org, jobId, itemId)).item;
  if (Math.floor(current.receivedMask / 2 ** index) % 2 !== 1)
    throw failed ? unavailable() : conflict();
  return receipt(current);
}
async function retainedFile(env: AppBindings, org: string, jobId: string, path: string) {
  const [file] = await createDb(env.DB)
    .select()
    .from(mailSourceFile)
    .where(
      and(
        eq(mailSourceFile.organizationId, org),
        eq(mailSourceFile.jobId, jobId),
        eq(mailSourceFile.pathKey, archivePathKey(path)),
      ),
    )
    .limit(1);
  if (!file || file.state !== "verified" || JSON.parse(file.path) !== path) throw invalid();
  return file;
}
async function references(
  env: AppBindings,
  org: string,
  job: typeof mailSourceJob.$inferSelect,
  record: SourcePlanRecord,
) {
  const root = sourceImportRoot.parse(JSON.parse(job.root)),
    metadata = record.metadata ? await retainedFile(env, org, job.id, record.metadata.path) : null,
    source = record.source ? await retainedFile(env, org, job.id, record.source.path) : null;
  if (
    (!source && !metadata) ||
    record.sourceKey !== archivePathKey(record.metadata?.path ?? record.filename) ||
    (metadata &&
      (metadata.size !== record.metadata!.size || metadata.sha256 !== record.metadata!.sha256)) ||
    (root.source !== "proton" && metadata)
  )
    throw invalid();
  if (record.source) {
    const locator = record.source;
    if (
      !source ||
      locator.start > locator.end ||
      locator.end > source.size ||
      record.rawSize !== locator.end - locator.start ||
      locator.dialect !== root.mboxDialect
    )
      throw invalid();
    if (
      locator.dialect === null &&
      (locator.start !== 0 ||
        locator.end !== source.size ||
        record.filename !== locator.path ||
        (record.mime &&
          (record.mime.size !== source.size ||
            record.mime.sha256 !== source.sha256 ||
            record.mime.chunks.some((chunk) => chunk.cursor !== null))))
    )
      throw invalid();
    if (
      locator.dialect !== null &&
      record.mime?.chunks.some(
        (chunk) =>
          !chunk.cursor || chunk.cursor.offset < locator.start || chunk.cursor.offset > locator.end,
      )
    )
      throw invalid();
  } else if (record.rawSize !== 0 || record.mime !== null) throw invalid();
  if (
    !record.issue &&
    (!record.receivedAt ||
      !record.mime?.size ||
      !record.normalized?.size ||
      record.labelsIncomplete ||
      record.filename.length > 1000)
  )
    throw invalid();
  if (record.issue && record.normalized !== null) throw invalid();
  return { sourceFileId: source?.id ?? null, metadataFileId: metadata?.id ?? null };
}
async function retainedRecord(env: AppBindings, item: Item) {
  const bytes = new Uint8Array(item.size),
    declaration = input(item);
  let offset = 0;
  for (let index = 0; index < declaration.chunks.length; index++) {
    const part = await chunkBytes(env, item, index);
    bytes.set(part, offset);
    offset += part.length;
  }
  if (offset !== bytes.length || archiveSha256(bytes) !== item.sha256) throw invalid();
  let decoded: unknown;
  try {
    decoded = decodeArchiveMetadata(bytes, SOURCE_PLAN_LIMITS.recordBytes);
  } catch {
    throw invalid();
  }
  const parsed = sourcePlanRecord.safeParse(decoded);
  if (!parsed.success) throw invalid();
  const record = parsed.data;
  if (
    record.ordinal !== item.ordinal ||
    record.sourceKey !== item.sourceKey ||
    archiveSha256(encodeArchiveMetadata(record, SOURCE_PLAN_LIMITS.recordBytes)) !== item.sha256
  )
    throw invalid();
  return record;
}
export async function readRetainedSourceItem(
  env: AppBindings,
  org: string,
  jobId: string,
  itemId: string,
) {
  const ctx = await context(env, org, jobId, itemId);
  if (ctx.item.state !== "verified") throw conflict();
  return { ...ctx, record: await retainedRecord(env, ctx.item) };
}
export async function verifySourceItem(
  env: AppBindings,
  org: string,
  jobId: string,
  itemId: string,
) {
  const ctx = await context(env, org, jobId, itemId);
  if (ctx.item.state === "verified") return receipt(ctx.item);
  if (ctx.job.state !== "source_verified" || ctx.job.itemsState === "verified") throw conflict();
  const record = await retainedRecord(env, ctx.item),
    declaration = input(ctx.item);
  const refs = await references(env, org, ctx.job, record),
    preview = c.sourceItemPreview.parse({
      filename: record.filename.slice(0, 500),
      filenameShortened: record.filename.length > 500,
      issue: record.issue,
      receivedAt: record.receivedAt,
      folder: record.folder,
      unread: record.unread,
      starred: record.starred,
      labelCount: record.labelCount,
    });
  let failed = false;
  try {
    assertLiveService(env);
    await ctx.db
      .run(sql`UPDATE mail_source_item SET state='verified',preview=${JSON.stringify(preview)},source_file_id=${refs.sourceFileId},metadata_file_id=${refs.metadataFileId}
      WHERE id=${itemId} AND organization_id=${org} AND job_id=${jobId} AND state='staging' AND received_mask=${2 ** declaration.chunks.length - 1}
      AND EXISTS(SELECT 1 FROM mail_source_job WHERE id=${jobId} AND organization_id=${org} AND state='source_verified' AND items_state!='verified')`);
  } catch {
    failed = true;
  }
  const current = (await context(env, org, jobId, itemId)).item;
  if (current.state !== "verified") throw failed ? unavailable() : conflict();
  return receipt(current);
}
export async function verifySourceItems(env: AppBindings, org: string, jobId: string) {
  const job = await ownedSourceJob(env, org, jobId),
    db = createDb(env.DB),
    root = sourceImportRoot.parse(JSON.parse(job.root));
  if (job.itemsState === "verified") return progress(job);
  if (job.state !== "source_verified") throw conflict();
  const items = await db
    .select()
    .from(mailSourceItem)
    .where(
      and(
        eq(mailSourceItem.organizationId, org),
        eq(mailSourceItem.jobId, jobId),
        sql`${mailSourceItem.ordinal} >= ${job.verifiedItems}`,
      ),
    )
    .orderBy(asc(mailSourceItem.ordinal))
    .limit(5);
  if (!items.length) throw conflict();
  let digest = job.itemsHash ?? ARCHIVE_V2_INVENTORY_START,
    ready = job.readyItems,
    rejected = job.rejectedItems;
  for (const [index, item] of items.entries()) {
    if (item.ordinal !== job.verifiedItems + index || item.state !== "verified") throw conflict();
    const saved = receipt(item);
    if (saved.preview!.issue) rejected++;
    else ready++;
    digest = archiveV2InventoryNext(digest, item.sourceKey, item.sha256);
  }
  const verified = job.verifiedItems + items.length,
    complete = verified === root.totalCount;
  if (
    verified > root.totalCount ||
    ready > root.readyCount ||
    rejected > root.rejectedCount ||
    (complete &&
      (ready !== root.readyCount ||
        rejected !== root.rejectedCount ||
        digest !== root.inventorySha256))
  )
    throw invalid();
  let failed = false;
  try {
    assertLiveService(env);
    await db.run(sql`UPDATE mail_source_job SET items_state=${complete ? "verified" : "verifying"},verified_items=${verified},ready_items=${ready},rejected_items=${rejected},items_hash=${digest}
      WHERE id=${jobId} AND organization_id=${org} AND state='source_verified' AND items_state=${job.itemsState} AND verified_items=${job.verifiedItems} AND ready_items=${job.readyItems} AND rejected_items=${job.rejectedItems} AND items_hash IS ${job.itemsHash}
      AND NOT EXISTS(SELECT 1 FROM mail_source_item WHERE job_id=${jobId} AND organization_id=${org} AND ordinal>=${job.verifiedItems} AND ordinal<${verified} AND state!='verified')`);
  } catch {
    failed = true;
  }
  const current = await ownedSourceJob(env, org, jobId);
  if (current.verifiedItems < verified) throw failed ? unavailable() : conflict();
  return progress(current);
}
