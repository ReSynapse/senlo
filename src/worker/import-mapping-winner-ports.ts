/** Owned immutable verified-index probes. One SQL statement proves the current
 * anchor and earliest candidate together; an absent candidate is authoritative
 * only while that anchor remains valid. This is not publication authority. */
import { alias } from "drizzle-orm/sqlite-core";
import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { archiveSha256 } from "../core/archive-hash.ts";
import { encodeArchiveMetadata } from "../core/archive-metadata.ts";
import { importMappingSource, importMappingSelector } from "../core/contracts/import-mapping.ts";
import {
  checkImportMappingRule,
  importMappingSelectorHash,
} from "../core/import-mapping-manifest.ts";
import { decodeImportMappingSemanticsCursor } from "../core/import-mapping-semantics.ts";
import type {
  SourceImportMappingWinnerBinding,
  SourceImportMappingWinnerPorts,
  SourceImportMappingWinnerQuery,
} from "../core/import-mapping-winners.ts";
import { createDb } from "./db/client.ts";
import {
  importMappingReview,
  importMappingIndex,
  mailSourceJob,
  mailSourceItem,
  mailbox,
} from "./db/schema/index.ts";
import {
  openMappingVerification,
  validateMappingVerificationRow,
} from "./import-mapping-verification-store.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  count = z
    .number()
    .int()
    .nonnegative()
    .safe()
    .refine((n) => !Object.is(n, -0)),
  origin = z.enum(["inbox", "sent", "drafts"]),
  folder = z.enum(["inbox", "sent", "drafts", "archive", "trash", "spam"]);
const bindingSchema = z
  .object({
    mappingId: z.uuid(),
    mappingRootSha256: hash,
    indexRevision: count,
    source: importMappingSource,
    sourceItemId: z.uuid(),
    sourceItemSha256: hash,
  })
  .strict();
const querySchema = z
  .object({
    binding: bindingSchema,
    selector: importMappingSelector,
    selectorSha256: hash,
    field: z.enum(["folder", "category", "unread", "starred"]),
    when: z.object({ originFolder: origin.nullable(), folder: folder.nullable() }).strict(),
  })
  .strict();
const conflict = () =>
  new HTTPException(409, {
    message: "Verified mapping index or original source changed. Refresh this same review.",
  });
function equal(a: unknown, b: unknown) {
  const x = encodeArchiveMetadata(a, 16384),
    y = encodeArchiveMetadata(b, 16384);
  return x.length === y.length && x.every((byte, i) => byte === y[i]);
}
export async function createVerifiedImportMappingWinnerPorts(
  env: AppBindings,
  org: string,
  reviewId: string,
  sourceItemId: string,
  sourceItemSha256: string,
): Promise<{ binding: SourceImportMappingWinnerBinding; ports: SourceImportMappingWinnerPorts }> {
  assertLiveService(env);
  const capturedItemId = z.uuid().parse(sourceItemId),
    capturedItemSha = hash.parse(sourceItemSha256),
    context = await openMappingVerification(env, org, reviewId);
  if (context.review.verificationState !== "verified" || !context.review.verificationCursor)
    throw conflict();
  try {
    if (
      decodeImportMappingSemanticsCursor(
        context.review.verificationCursor,
        context.root,
        context.binding,
      ).phase !== "done"
    )
      throw conflict();
  } catch {
    throw conflict();
  }
  const db = createDb(env.DB),
    [item] = await db
      .select()
      .from(mailSourceItem)
      .where(
        and(
          eq(mailSourceItem.id, capturedItemId),
          eq(mailSourceItem.organizationId, org),
          eq(mailSourceItem.jobId, context.binding.sourceJournalId),
        ),
      )
      .limit(1);
  assertLiveService(env);
  if (!item || item.state !== "verified" || item.sha256 !== capturedItemSha) throw conflict();
  const captured = bindingSchema.parse({
    mappingId: context.review.id,
    mappingRootSha256: context.review.rootSha256,
    indexRevision: context.review.verificationRevision,
    source: context.root.source,
    sourceItemId: capturedItemId,
    sourceItemSha256: capturedItemSha,
  });
  if (captured.source.kind !== "source-v2") throw conflict();
  const binding = Object.freeze({ ...captured, source: Object.freeze({ ...captured.source }) }),
    candidate = alias(importMappingIndex, "winner_candidate"),
    r = importMappingReview,
    s = mailSourceJob,
    x = mailSourceItem,
    m = mailbox;
  return {
    binding,
    ports: {
      async earliest(input: SourceImportMappingWinnerQuery) {
        assertLiveService(env);
        let query: z.output<typeof querySchema>;
        try {
          query = querySchema.parse(input);
          if (
            !equal(query.binding, binding) ||
            query.selector.kind === "portable-category" ||
            query.selector.kind === "portable-folder-group" ||
            query.selectorSha256 !== importMappingSelectorHash(binding.source, query.selector)
          )
            throw conflict();
        } catch {
          throw conflict();
        }
        // The scalar subquery fixes the equality-prefix of mapping_index_earliest;
        // ordinal supplies LIMIT1 without scanning rules or sorting a temporary tree.
        const first = sql`(SELECT q.id FROM import_mapping_index q INDEXED BY mapping_index_earliest
        WHERE q.organization_id=${org} AND q.review_id=${binding.mappingId} AND q.kind='rule-field'
        AND q.selector_sha256=${query.selectorSha256} AND q.field=${query.field}
        AND q.when_origin IS ${query.when.originFolder} AND q.when_folder IS ${query.when.folder}
        ORDER BY q.ordinal LIMIT 1)`;
        const [found] = await db
          .select({ anchor: r.id, index: candidate })
          .from(r)
          .innerJoin(s, and(eq(s.id, r.sourceJournalId), eq(s.organizationId, r.organizationId)))
          .innerJoin(m, and(eq(m.id, s.mailboxId), eq(m.organizationId, s.organizationId)))
          .innerJoin(
            x,
            and(
              eq(x.id, capturedItemId),
              eq(x.organizationId, s.organizationId),
              eq(x.jobId, s.id),
            ),
          )
          .leftJoin(candidate, eq(candidate.id, first))
          .where(
            and(
              eq(r.id, binding.mappingId),
              eq(r.organizationId, org),
              eq(r.sourceJournalId, context.binding.sourceJournalId),
              eq(r.state, "declared"),
              eq(r.rootSha256, binding.mappingRootSha256),
              eq(r.root, context.review.root),
              eq(r.revision, context.review.revision),
              eq(r.verificationState, "verified"),
              eq(r.verificationRevision, binding.indexRevision),
              eq(r.verificationCursor, context.review.verificationCursor!),
              eq(s.root, context.source.job.root),
              eq(s.mailboxId, context.source.job.mailboxId),
              eq(s.state, "source_verified"),
              eq(s.itemsState, "verified"),
              eq(s.verifiedFiles, context.source.job.verifiedFiles),
              eq(s.verifiedBytes, context.source.job.verifiedBytes),
              eq(s.inventoryHash, context.source.job.inventoryHash),
              eq(s.verifiedItems, context.source.job.verifiedItems),
              eq(s.readyItems, context.source.job.readyItems),
              eq(s.rejectedItems, context.source.job.rejectedItems),
              sql`${s.itemsHash} IS ${context.source.job.itemsHash}`,
              eq(x.state, "verified"),
              eq(x.sha256, binding.sourceItemSha256),
              eq(x.ordinal, item.ordinal),
              eq(x.sourceKey, item.sourceKey),
              eq(x.size, item.size),
              eq(x.chunks, item.chunks),
              eq(x.receivedMask, item.receivedMask),
              sql`${x.sourceFileId} IS ${item.sourceFileId}`,
              sql`${x.metadataFileId} IS ${item.metadataFileId}`,
            ),
          )
          .limit(1);
        assertLiveService(env);
        if (!found || found.anchor !== binding.mappingId) throw conflict();
        if (found.index === null) return null;
        try {
          const decoded = validateMappingVerificationRow(context, found.index);
          if (decoded.entry.kind !== "rule-field") throw conflict();
          const value = decoded.entry.value,
            rule = checkImportMappingRule(binding.source, value.rule);
          if (
            value.field !== query.field ||
            decoded.selectorSha256 !== query.selectorSha256 ||
            !equal(rule.selector, query.selector) ||
            rule.when.originFolder !== query.when.originFolder ||
            rule.when.folder !== query.when.folder ||
            rule.action[query.field] === undefined
          )
            throw conflict();
          return {
            mappingId: binding.mappingId,
            mappingRootSha256: binding.mappingRootSha256,
            indexRevision: binding.indexRevision,
            selectorSha256: query.selectorSha256,
            rule,
            ruleSha256: archiveSha256(encodeArchiveMetadata(rule, 1024 * 1024)),
          };
        } catch {
          throw conflict();
        }
      },
    },
  };
}
