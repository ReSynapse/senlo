/** Resumable private preparation, followed by one SQL publication transaction.
 * This module has no provider, classification, forwarding or Notion port. */
import { and, asc, eq, sql, getTableColumns } from "drizzle-orm";
import {
  sourcePublicationHeadSql,
  sourcePublicationHeadCondition,
} from "./source-publication-head.ts";
import { HTTPException } from "hono/http-exception";
import {
  sourceMappingExecutionCondition,
  sourceMappingExecutionStatement,
  SOURCE_MAPPING_EXECUTION_SQL,
  SOURCE_MAPPING_EXECUTION_PUBLICATION_SQL,
  SOURCE_MAPPING_EXECUTION_ORGANIZATION_SQL,
} from "./source-mapping-execution.ts";
import { archiveSha256 } from "../core/archive-hash.ts";
import { importLanding } from "../core/import-landing.ts";
import {
  archiveV2Descriptor,
  type ArchiveV2WireDescriptor,
} from "../core/contracts/mail-archive-v2.ts";
import {
  decodeV2AttachmentIndex,
  decodeV2AttachmentMetadata,
  decodeV2Evidence,
} from "../core/portable-v2-metadata.ts";
import {
  category,
  mailAttachment,
  mailImportEntry,
  mailImportFile,
  mailOriginal,
  mail,
} from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { assertLiveService } from "./recovery-mode.ts";
import {
  importObjectContext,
  importSnapshotDescriptor,
  sealedImportReference,
} from "./mail-import-objects.ts";

const PAGE = 2,
  LEASE = 5 * 60_000;
const conflict = () =>
  new HTTPException(409, {
    message: "Snapshot publication changed or is processing. Refresh its journal.",
  });
const invalid = () =>
  new HTTPException(422, {
    message: "Snapshot metadata or accounting is inconsistent with its reviewed source.",
  });
const unavailable = () =>
  new HTTPException(503, {
    message:
      "Snapshot publication could not be confirmed. Its private journal is retained; refresh and retry.",
  });
type Context = Awaited<ReturnType<typeof importObjectContext>>;
function headSql(ctx: Context, job: string, org: string) {
  return ctx.mapping
    ? `((${job})=${SOURCE_MAPPING_EXECUTION_PUBLICATION_SQL} AND (${org})=${SOURCE_MAPPING_EXECUTION_ORGANIZATION_SQL} AND ${SOURCE_MAPPING_EXECUTION_SQL})`
    : sourcePublicationHeadSql(job, org);
}
function headCondition(ctx: Context, job: string, org: string) {
  return ctx.mapping
    ? sourceMappingExecutionCondition(ctx.mapping)
    : sourcePublicationHeadCondition(job, org);
}
type Original = typeof mailOriginal.$inferSelect;

async function originalFor(ctx: Context, orgId: string) {
  const [original] = await ctx.db
    .select()
    .from(mailOriginal)
    .where(
      and(
        eq(mailOriginal.organizationId, orgId),
        eq(mailOriginal.mailboxId, ctx.job.mailboxId),
        ctx.kind === "source"
          ? ctx.entry.publicationOriginalId
            ? eq(mailOriginal.id, ctx.entry.publicationOriginalId)
            : and(
                eq(mailOriginal.sha256, ctx.entry.sha256),
                sql`(${mailOriginal.state}='ready' OR ${mailOriginal.copyKey}=${ctx.metadata.id})`,
              )
          : eq(mailOriginal.copyKey, ctx.metadata.id),
      ),
    )
    .orderBy(
      sql`CASE WHEN ${mailOriginal.state}='ready' THEN 0 ELSE 1 END`,
      asc(mailOriginal.createdAt),
      asc(mailOriginal.id),
    )
    .limit(1);
  if (
    original &&
    (original.sha256 !== ctx.entry.sha256 ||
      original.size !== ctx.entry.size ||
      (original.state === "ready" && !original.mailId))
  )
    throw conflict();
  return original;
}
async function categoryFor(
  ctx: Context,
  orgId: string,
  definition: ArchiveV2WireDescriptor["category"],
) {
  if (!definition) return null;
  const [exact] = await ctx.db
    .select({ id: category.id })
    .from(category)
    .where(
      and(
        eq(category.organizationId, orgId),
        eq(category.name, definition.name),
        eq(category.description, definition.description),
        eq(category.color, definition.color),
      ),
    )
    .limit(1);
  rowFits([orgId, definition.name, definition.description, definition.color]);
  if (exact)
    return {
      id: exact.id,
      name: definition.name,
      description: definition.description,
      color: definition.color,
      create: false,
    };
  const suffix = archiveSha256(
    new TextEncoder().encode(
      JSON.stringify({
        name: definition.name,
        description: definition.description,
        color: definition.color,
      }),
    ),
  ).slice(0, 8);
  for (const name of [definition.name, `${definition.name.slice(0, 30)} ${suffix}`]) {
    const [saved] = await ctx.db
      .select()
      .from(category)
      .where(and(eq(category.organizationId, orgId), eq(category.name, name)))
      .limit(1);
    if (!saved)
      return {
        id: crypto.randomUUID(),
        name,
        description: definition.description,
        color: definition.color,
        create: true,
      };
    if (saved.description === definition.description && saved.color === definition.color)
      return {
        id: saved.id,
        name,
        description: saved.description,
        color: saved.color,
        create: false,
      };
  }
  throw conflict();
}
/** Exact SQLite record payload size for this INSERT's complete scalar row. It
 * rejects unsupported UTF-16 before the database bridge can replace code units. */
function rowFits(values: readonly (string | number | null)[]) {
  const utf8 = new TextEncoder(),
    decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const varint = (n: number) => {
    let width = 1;
    while (n >= 128) {
      width++;
      n = Math.floor(n / 128);
    }
    return width;
  };
  let body = 0,
    serials = 0;
  for (const value of values) {
    let size = 0,
      serial = 0;
    if (typeof value === "string") {
      const bytes = utf8.encode(value);
      if (decoder.decode(bytes) !== value) throw invalid();
      size = bytes.length;
      serial = size * 2 + 13;
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) throw invalid();
      if (value === 0 || value === 1) serial = value === 0 ? 8 : 9;
      else if (!Number.isSafeInteger(value)) {
        size = 8;
        serial = 7;
      } else {
        const ranges = [
          [-128, 127, 1, 1],
          [-32768, 32767, 2, 2],
          [-8388608, 8388607, 3, 3],
          [-2147483648, 2147483647, 4, 4],
          [-140737488355328, 140737488355327, 6, 5],
        ];
        const range = ranges.find(([low, high]) => value >= low! && value <= high!);
        size = range?.[2] ?? 8;
        serial = range?.[3] ?? 6;
      }
    }
    body += size;
    serials += varint(serial);
  }
  let header = serials + 1;
  while (header !== serials + varint(header)) header = serials + varint(header);
  if (body + header > 2_000_000)
    throw new HTTPException(422, {
      message:
        "This snapshot exceeds the database row bound. Its source remains retained; publication is refused without truncation.",
    });
}
function mailValues(
  ctx: Context,
  original: Original,
  wire: ArchiveV2WireDescriptor,
  categoryId: string | null,
) {
  const m = wire.message;
  // Historical role cannot turn a blocked or unknown send into acceptance.
  // Only legacy idle Sent copies may infer sent from their preserved origin.
  const delivery =
    m.deliveryState === "sent" || (m.deliveryState === "idle" && m.originFolder === "sent")
      ? "sent"
      : m.deliveryState === "idle"
        ? "idle"
        : "uncertain";
  const landing = importLanding(m.folder, m.originFolder, m.unread);
  const row: [string, string | number | null][] = [
    ["id", original.candidateMailId],
    ["organization_id", ctx.entry.organizationId],
    ["mailbox_id", ctx.job.mailboxId],
    ["sender", m.from],
    ["recipient", m.to],
    ["sender_name", m.senderName],
    ["subject", m.subject],
    ["body", m.text],
    ["folder", landing.folder],
    ["origin_folder", m.originFolder],
    ["unread", +landing.unread],
    ["starred", +m.starred],
    ["received_at", m.receivedAt],
    ["message_id", m.messageId],
    ["source", "import"],
    ["delivery_state", delivery],
    ["has_original", 1],
    ["content_truncated", +m.contentTruncated],
    ["category_id", categoryId],
    ["confidence", m.confidence],
    ["classification_model", m.classificationModel],
    ["cc", m.cc],
    ["bcc", m.bcc],
    ["header_to", JSON.stringify(m.headerTo)],
    ["reply_to", JSON.stringify(m.replyTo)],
    ["rfc_message_id", m.rfcMessageId],
    ["in_reply_to", JSON.stringify(m.inReplyTo)],
    ["references", JSON.stringify(m.references)],
    ["provider_message_id", m.providerMessageId],
    ["headers_known", +m.headersKnown],
    ["envelope_to", m.envelopeTo],
    ["spam_verdict", m.spamVerdict],
    ["spam_source", m.spamSource],
    ["spam_revision", m.spamRevision],
    ["spam_classified_at", m.spamClassifiedAt],
    ["reply_to_id", null],
    ["is_demo", 0],
    ["active_send_attempt_id", null],
    ["send_revision", m.sendRevision],
    ["attachment_revision", m.attachmentRevision],
  ];
  rowFits(row.map(([, value]) => value));
  return row;
}
async function receipt(ctx: Context, orgId: string, total: number) {
  const [entry] = await ctx.db
    .select()
    .from(mailImportEntry)
    .where(
      and(
        eq(mailImportEntry.id, ctx.entry.id),
        eq(mailImportEntry.organizationId, orgId),
        eq(mailImportEntry.jobId, ctx.job.id),
      ),
    )
    .limit(1);
  if (!entry || !["importing", "imported", "duplicate"].includes(entry.state)) throw conflict();
  if (entry.state !== "importing") {
    if (
      !entry.mailId ||
      !(await ctx.db.query.mail.findFirst({
        where: (m, { and, eq }) =>
          and(
            eq(m.id, entry.mailId!),
            eq(m.organizationId, orgId),
            eq(m.mailboxId, ctx.job.mailboxId),
          ),
      }))
    )
      throw conflict();
  }
  return {
    entryId: entry.id,
    state:
      entry.state === "importing"
        ? ("preparing" as const)
        : (entry.state as "imported" | "duplicate"),
    mailId: entry.state === "importing" ? null : entry.mailId,
    preparedAttachments: entry.publicationCursor,
    totalAttachments: total,
  };
}

async function verifiedSnapshot(
  ctx: Context,
  env: AppBindings,
  orgId: string,
  wire: ArchiveV2WireDescriptor,
  indexRef: Awaited<ReturnType<typeof sealedImportReference>>,
  files: ReturnType<typeof decodeV2AttachmentIndex>,
) {
  const entryId = ctx.entry.id;
  const ready = await sourceMappingExecutionStatement(
    env,
    ctx.mapping,
    "SELECT count(*) n FROM mail_import_object WHERE entry_id=? AND organization_id=? AND state='ready'",
  )
    .bind(entryId, orgId)
    .first<{ n: number }>();
  if (
    ready?.n !==
    3 + (wire.sourceEvidence ? 2 : 0) + files.length * 2 + (ctx.kind === "source" ? 1 : 0)
  )
    throw conflict();
  const descriptor = await sealedImportReference(
    ctx,
    env,
    orgId,
    "descriptor",
    null,
    ctx.metadata.descriptor,
  );
  const mime = await sealedImportReference(ctx, env, orgId, "mime", null, wire.eml);
  const evidence = wire.sourceEvidence
    ? await sealedImportReference(ctx, env, orgId, "evidence", null, wire.sourceEvidence, true)
    : null;
  let source = null;
  if (evidence) {
    let header;
    try {
      header = decodeV2Evidence(evidence.bytes!);
    } catch {
      throw invalid();
    }
    if (header.sha256 !== wire.eml.sha256 || header.size !== wire.eml.size) throw invalid();
    source = await sealedImportReference(ctx, env, orgId, "source-metadata", null, header.metadata);
  }
  const baseline =
    descriptor.object.size +
    indexRef.object.size +
    mime.object.size +
    (evidence?.object.size ?? 0) +
    (source?.object.size ?? 0);
  if (
    baseline + files.reduce((sum, file) => sum + file.size + file.metadata.size, 0) !==
    ctx.metadata.logicalBytes
  )
    throw invalid();
  return { descriptor, mime, evidence, source, baseline };
}

// Native exports use the mail ID until a portable copy key exists. Recognizing
// that identity must not manufacture an Original (especially for edited drafts).
async function isNativeCopy(ctx: Context, orgId: string) {
  if (ctx.kind !== "portable") return false;
  const [existing] = await ctx.db
    .select({ id: mail.id, hasOriginal: mail.hasOriginal })
    .from(mail)
    .where(
      and(
        eq(mail.id, ctx.metadata.id),
        eq(mail.organizationId, orgId),
        eq(mail.mailboxId, ctx.job.mailboxId),
      ),
    )
    .limit(1);
  if (!existing) return false;
  const [original] = await ctx.db
    .select()
    .from(mailOriginal)
    .where(
      and(
        eq(mailOriginal.mailId, existing.id),
        eq(mailOriginal.organizationId, orgId),
        eq(mailOriginal.mailboxId, ctx.job.mailboxId),
      ),
    )
    .limit(1);
  if (original?.copyKey === ctx.metadata.id) return false; // Existing portable path.
  if (
    ctx.entry.publicationOriginalId ||
    (existing.hasOriginal && !original) ||
    (original &&
      (original.copyKey !== "" ||
        original.state !== "ready" ||
        original.sha256 !== ctx.entry.sha256 ||
        original.size !== ctx.entry.size))
  )
    throw conflict();
  return true;
}

async function publishNativeCopy(
  ctx: Context,
  env: AppBindings,
  orgId: string,
  wire: ArchiveV2WireDescriptor,
  indexRef: Awaited<ReturnType<typeof sealedImportReference>>,
  files: ReturnType<typeof decodeV2AttachmentIndex>,
) {
  const { baseline } = await verifiedSnapshot(ctx, env, orgId, wire, indexRef, files);
  const cursor = ctx.entry.publicationCursor;
  if (
    !Number.isSafeInteger(cursor) ||
    cursor < 0 ||
    cursor > files.length ||
    (ctx.entry.publicationAttempt &&
      ctx.entry.publicationBytes !==
        baseline +
          files.slice(0, cursor).reduce((sum, file) => sum + file.size + file.metadata.size, 0))
  )
    throw invalid();
  // Recheck ownership and legacy identity in every conditional write. A native
  // draft has no retained MIME hash; its stable ID survives later draft edits.
  const target = `EXISTS (SELECT 1 FROM mail m WHERE m.id=? AND m.organization_id=? AND m.mailbox_id=?
    AND (m.has_original=0 OR EXISTS (SELECT 1 FROM mail_original o WHERE o.mail_id=m.id AND o.organization_id=m.organization_id AND o.mailbox_id=m.mailbox_id AND o.state='ready' AND o.copy_key='' AND o.sha256=? AND o.size=?))
    AND NOT EXISTS (SELECT 1 FROM mail_original o WHERE o.mail_id=m.id AND (o.organization_id!=m.organization_id OR o.mailbox_id!=m.mailbox_id OR o.state!='ready' OR o.copy_key!='' OR o.sha256!=? OR o.size!=?)))`;
  const targetValues = [
    ctx.metadata.id,
    orgId,
    ctx.job.mailboxId,
    ctx.entry.sha256,
    ctx.entry.size,
    ctx.entry.sha256,
    ctx.entry.size,
  ];
  const active = `id=? AND organization_id=? AND job_id=? AND publication_original_id IS NULL
    AND EXISTS (SELECT 1 FROM mail_import_job j WHERE j.id=mail_import_entry.job_id AND j.organization_id=mail_import_entry.organization_id AND j.state='active' AND ${headSql(ctx, "j.id", "j.organization_id")})`;
  const activeValues = [ctx.entry.id, orgId, ctx.job.id];
  if (!ctx.entry.publicationAttempt) {
    if (cursor !== 0 || ctx.entry.publicationBytes !== 0) throw conflict();
    await sourceMappingExecutionStatement(
      env,
      ctx.mapping,
      `UPDATE mail_import_entry SET state='importing',reason=NULL,publication_attempt=?,publication_bytes=?
      WHERE ${active} AND state IN ('pending','failed') AND publication_attempt IS NULL AND ${target}`,
    )
      .bind(crypto.randomUUID(), baseline, ...activeValues, ...targetValues)
      .run();
  } else if (cursor < files.length) {
    const page = files.slice(cursor, cursor + PAGE);
    for (const expected of page) {
      const metadata = await sealedImportReference(
        ctx,
        env,
        orgId,
        "attachment-metadata",
        expected.id,
        expected.metadata,
        true,
      );
      await sealedImportReference(ctx, env, orgId, "attachment", expected.id, expected);
      let file;
      try {
        file = decodeV2AttachmentMetadata(metadata.bytes!);
      } catch {
        throw invalid();
      }
      if (file.id !== expected.id || file.size !== expected.size || file.sha256 !== expected.sha256)
        throw invalid();
    }
    await sourceMappingExecutionStatement(
      env,
      ctx.mapping,
      `UPDATE mail_import_entry SET publication_cursor=?,publication_bytes=publication_bytes+?
      WHERE ${active} AND state='importing' AND publication_attempt=? AND publication_cursor=? AND publication_bytes=? AND ${target}`,
    )
      .bind(
        cursor + page.length,
        page.reduce((sum, file) => sum + file.size + file.metadata.size, 0),
        ...activeValues,
        ctx.entry.publicationAttempt,
        cursor,
        ctx.entry.publicationBytes,
        ...targetValues,
      )
      .run();
  } else {
    await sourceMappingExecutionStatement(
      env,
      ctx.mapping,
      `UPDATE mail_import_entry SET state='duplicate',mail_id=?,reason=NULL
      WHERE ${active} AND state='importing' AND publication_attempt=? AND publication_cursor=? AND publication_bytes=? AND ${target}`,
    )
      .bind(
        ctx.metadata.id,
        ...activeValues,
        ctx.entry.publicationAttempt,
        files.length,
        ctx.metadata.logicalBytes,
        ...targetValues,
      )
      .run();
  }
  const result = await receipt(ctx, orgId, files.length);
  if (ctx.entry.publicationAttempt && cursor === files.length && result.state !== "duplicate")
    throw conflict();
  return result;
}

async function publishSnapshotWork(
  env: AppBindings,
  orgId: string,
  jobId: string,
  entryId: string,
  ctx: Context,
) {
  if (ctx.kind === "source") {
    if (!ctx.entry.sourceSnapshotVerified || !ctx.entry.sourceMetadataVerified) throw conflict();
    await sealedImportReference(
      ctx,
      env,
      orgId,
      "source-normalized",
      null,
      ctx.metadata.normalized,
    );
  }
  const wire = await importSnapshotDescriptor(ctx, env, orgId);
  const indexRef = await sealedImportReference(
    ctx,
    env,
    orgId,
    "attachment-index",
    null,
    wire.attachmentIndex,
    true,
  );
  let files;
  try {
    files = decodeV2AttachmentIndex(indexRef.bytes!);
    if (files.length !== wire.attachmentIndex.count) throw invalid();
    const { attachmentIndex: _, ...rest } = wire;
    archiveV2Descriptor.parse({ ...rest, attachments: [] }); // File identity/schema is checked one bounded page at a time below.
  } catch {
    throw invalid();
  }
  if (["imported", "duplicate"].includes(ctx.entry.state)) return receipt(ctx, orgId, files.length);
  if (ctx.kind === "source" && ctx.source.job.publicationHeadId !== ctx.job.id) throw conflict();
  if (ctx.job.state !== "active" || !["pending", "failed", "importing"].includes(ctx.entry.state))
    throw conflict();
  if (ctx.entry.state === "failed" && ctx.entry.publicationAttempt) {
    await sourceMappingExecutionStatement(
      env,
      ctx.mapping,
      `UPDATE mail_import_entry SET state='importing',reason=NULL WHERE id=? AND organization_id=? AND job_id=? AND state='failed' AND publication_attempt=? AND EXISTS (SELECT 1 FROM mail_import_job WHERE id=? AND organization_id=? AND state='active') AND ${headSql(ctx, "mail_import_entry.job_id", "mail_import_entry.organization_id")}`,
    )
      .bind(entryId, orgId, jobId, ctx.entry.publicationAttempt, jobId, orgId)
      .run();
    const current = await receipt(ctx, orgId, files.length);
    if (current.state !== "preparing") return current;
    ctx.entry.state = "importing";
    ctx.entry.reason = null;
  }
  if (await isNativeCopy(ctx, orgId))
    return publishNativeCopy(ctx, env, orgId, wire, indexRef, files);
  let original = await originalFor(ctx, orgId);
  if (ctx.kind === "source" && original?.state === "pending" && ctx.entry.publicationAttempt) {
    const [existing] = await ctx.db
      .select()
      .from(mailOriginal)
      .where(
        and(
          eq(mailOriginal.organizationId, orgId),
          eq(mailOriginal.mailboxId, ctx.job.mailboxId),
          eq(mailOriginal.sha256, ctx.entry.sha256),
          eq(mailOriginal.state, "ready"),
        ),
      )
      .orderBy(asc(mailOriginal.createdAt), asc(mailOriginal.id))
      .limit(1);
    if (existing) {
      await sourceMappingExecutionStatement(
        env,
        ctx.mapping,
        `UPDATE mail_import_entry SET publication_original_id=? WHERE id=? AND organization_id=? AND job_id=? AND state='importing' AND publication_attempt=? AND publication_original_id=? AND EXISTS(SELECT 1 FROM mail_original o JOIN mail m ON m.id=o.mail_id AND m.organization_id=o.organization_id WHERE o.id=? AND o.organization_id=? AND o.mailbox_id=? AND o.sha256=? AND o.size=? AND o.state='ready') AND ${headSql(ctx, "mail_import_entry.job_id", "mail_import_entry.organization_id")}`,
      )
        .bind(
          existing.id,
          entryId,
          orgId,
          jobId,
          ctx.entry.publicationAttempt,
          original.id,
          existing.id,
          orgId,
          ctx.job.mailboxId,
          ctx.entry.sha256,
          ctx.entry.size,
        )
        .run();
      const refreshed = await importObjectContext(env, orgId, jobId, entryId);
      if (refreshed.entry.publicationOriginalId !== existing.id) throw conflict();
      ctx.entry.publicationOriginalId = existing.id;
      original = existing;
    }
  }
  const remaining = files
    .slice(ctx.entry.publicationCursor)
    .reduce((sum, file) => sum + file.size + file.metadata.size, 0);
  if (
    ctx.entry.publicationAttempt &&
    (!Number.isSafeInteger(ctx.entry.publicationCursor) ||
      ctx.entry.publicationCursor < 0 ||
      ctx.entry.publicationCursor > files.length ||
      ctx.entry.publicationBytes + remaining !== ctx.metadata.logicalBytes)
  )
    throw invalid();
  if (
    !ctx.entry.publicationAttempt ||
    (original?.state === "pending" && original.attempt !== ctx.entry.publicationAttempt)
  ) {
    const { descriptor, mime, evidence, source, baseline } = await verifiedSnapshot(
      ctx,
      env,
      orgId,
      wire,
      indexRef,
      files,
    );
    const stored = {
      source: ctx.kind === "source" ? ctx.source.kind : "portable-v2",
      sourceKey: ctx.entry.sourceKey,
      ingestion: "import" as const,
      mimeKind: wire.eml.kind,
      objectKey: mime.attempt.objectKey,
      metadata: "{}",
      labels: [],
      evidenceEncoding: "typed-tree-v1" as const,
      evidenceObjectKey: evidence?.attempt.objectKey ?? null,
      evidenceSize: evidence?.object.size ?? null,
      evidenceSha256: evidence?.object.sha256 ?? null,
      sourceMetadataObjectKey: source?.attempt.objectKey ?? null,
      sourceMetadataSize: source?.object.size ?? null,
      sourceMetadataSha256: source?.object.sha256 ?? null,
      snapshotObjectKey: descriptor.attempt.objectKey,
      snapshotSize: descriptor.object.size,
      snapshotSha256: descriptor.object.sha256,
    };
    if (!original) {
      const values = {
          ...stored,
          labels: "[]",
          id: crypto.randomUUID(),
          organizationId: orgId,
          mailboxId: ctx.job.mailboxId,
          candidateMailId: crypto.randomUUID(),
          copyKey: ctx.metadata.id,
          sha256: ctx.entry.sha256,
          size: ctx.entry.size,
          createdAt: Date.now(),
        },
        columns = getTableColumns(mailOriginal),
        keys = Object.keys(values) as (keyof typeof values)[];
      await ctx.db.run(sql`INSERT INTO ${mailOriginal} (${sql.join(
        keys.map((key) => sql.identifier(columns[key].name)),
        sql`,`,
      )})
        SELECT ${sql.join(
          keys.map((key) => sql`${values[key]}`),
          sql`,`,
        )}
        WHERE ${headCondition(ctx, jobId, orgId)} ON CONFLICT DO NOTHING`);
      original = await originalFor(ctx, orgId);
    }
    if (!original) throw conflict();
    const attempt = crypto.randomUUID(),
      now = Date.now();
    if (original.state === "pending" && original.leaseUntil >= now) throw conflict();
    const statements = [];
    if (original.state === "pending")
      statements.push(
        sourceMappingExecutionStatement(
          env,
          ctx.mapping,
          `UPDATE mail_original SET attempt=?,lease_until=?,source=?,source_key=?,ingestion='import',mime_kind=?,object_key=?,metadata='{}',labels='[]',evidence_encoding='typed-tree-v1',evidence_object_key=?,evidence_size=?,evidence_sha256=?,source_metadata_object_key=?,source_metadata_size=?,source_metadata_sha256=?,snapshot_object_key=?,snapshot_size=?,snapshot_sha256=?
      WHERE id=? AND organization_id=? AND state='pending' AND lease_until<?
      AND EXISTS (SELECT 1 FROM mail_import_entry e JOIN mail_import_job j ON j.id=e.job_id AND j.organization_id=e.organization_id WHERE e.id=? AND e.organization_id=? AND e.job_id=? AND e.state IN ('pending','failed','importing') AND e.publication_attempt IS ? AND j.state='active' AND ${headSql(ctx, "j.id", "j.organization_id")})`,
        ).bind(
          attempt,
          now + LEASE,
          stored.source,
          ctx.entry.sourceKey,
          stored.mimeKind,
          stored.objectKey,
          stored.evidenceObjectKey,
          stored.evidenceSize,
          stored.evidenceSha256,
          stored.sourceMetadataObjectKey,
          stored.sourceMetadataSize,
          stored.sourceMetadataSha256,
          stored.snapshotObjectKey,
          stored.snapshotSize,
          stored.snapshotSha256,
          original.id,
          orgId,
          now,
          entryId,
          orgId,
          jobId,
          ctx.entry.publicationAttempt,
        ),
      );
    statements.push(
      sourceMappingExecutionStatement(
        env,
        ctx.mapping,
        `UPDATE mail_import_entry SET state='importing',reason=NULL,publication_original_id=?,publication_attempt=?,publication_bytes=?,reply_source_id=?
      WHERE id=? AND organization_id=? AND job_id=? AND state IN ('pending','failed','importing')
      AND publication_attempt IS ? AND EXISTS (SELECT 1 FROM mail_import_job WHERE id=? AND organization_id=? AND state='active') AND ${headSql(ctx, "mail_import_entry.job_id", "mail_import_entry.organization_id")}
      AND EXISTS (SELECT 1 FROM mail_original WHERE id=? AND organization_id=? AND (state='ready' OR (state='pending' AND attempt=?)))`,
      ).bind(
        original.id,
        attempt,
        baseline +
          files
            .slice(0, ctx.entry.publicationCursor)
            .reduce((sum, file) => sum + file.size + file.metadata.size, 0),
        wire.message.replyToId,
        entryId,
        orgId,
        jobId,
        ctx.entry.publicationAttempt,
        jobId,
        orgId,
        original.id,
        orgId,
        attempt,
      ),
    );
    await env.DB.batch(statements).catch(async () => {
      if (!(await receipt(ctx, orgId, files.length).catch(() => null))) throw unavailable();
    });
    return receipt(ctx, orgId, files.length);
  }
  if (!original || original.id !== ctx.entry.publicationOriginalId) throw conflict();
  const attempt = ctx.entry.publicationAttempt;
  if (original.state === "pending") {
    if (original.attempt !== attempt) throw conflict();
    const [renewed] = await ctx.db
      .update(mailOriginal)
      .set({ leaseUntil: Date.now() + LEASE })
      .where(
        and(
          eq(mailOriginal.id, original.id),
          eq(mailOriginal.organizationId, orgId),
          eq(mailOriginal.state, "pending"),
          eq(mailOriginal.attempt, attempt),
          headCondition(ctx, jobId, orgId),
        ),
      )
      .returning();
    if (!renewed) throw conflict();
    original = renewed;
  }
  if (ctx.entry.publicationCursor < files.length) {
    const page = files.slice(ctx.entry.publicationCursor, ctx.entry.publicationCursor + PAGE);
    for (const expected of page) {
      const metadata = await sealedImportReference(
          ctx,
          env,
          orgId,
          "attachment-metadata",
          expected.id,
          expected.metadata,
          true,
        ),
        content = await sealedImportReference(ctx, env, orgId, "attachment", expected.id, expected);
      let file;
      try {
        file = decodeV2AttachmentMetadata(metadata.bytes!);
      } catch {
        throw invalid();
      }
      if (file.id !== expected.id || file.size !== expected.size || file.sha256 !== expected.sha256)
        throw invalid();
      if (original.state === "pending") {
        const id = crypto.randomUUID();
        rowFits([
          id,
          file.id,
          orgId,
          content.attempt.objectKey,
          file.filename,
          file.type,
          file.disposition,
          file.contentId,
          file.size,
          file.sha256,
          Date.now(),
        ]);
        await env.DB.batch([
          sourceMappingExecutionStatement(
            env,
            ctx.mapping,
            `INSERT INTO mail_attachment(id,archive_id,organization_id,mail_id,object_key,filename,content_type,disposition,content_id,size,sha256,state,created_at)
            SELECT ?,?,?,NULL,?,?,?,?,?,?,?,'pending',? WHERE NOT EXISTS (SELECT 1 FROM mail_import_file WHERE entry_id=? AND organization_id=? AND source_file_id=?)
            AND EXISTS (SELECT 1 FROM mail_import_entry e JOIN mail_original o ON o.id=e.publication_original_id AND o.organization_id=e.organization_id JOIN mail_import_job j ON j.id=e.job_id AND j.organization_id=e.organization_id
             WHERE e.id=? AND e.organization_id=? AND e.state='importing' AND e.publication_attempt=? AND o.attempt=? AND o.state='pending' AND j.state='active' AND ${headSql(ctx, "j.id", "j.organization_id")})`,
          ).bind(
            id,
            file.id,
            orgId,
            content.attempt.objectKey,
            file.filename,
            file.type,
            file.disposition,
            file.contentId,
            file.size,
            file.sha256,
            Date.now(),
            entryId,
            orgId,
            file.id,
            entryId,
            orgId,
            attempt,
            attempt,
          ),
          sourceMappingExecutionStatement(
            env,
            ctx.mapping,
            `INSERT INTO mail_import_file(id,organization_id,entry_id,source_file_id,attachment_id,sha256,size)
            SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM mail_attachment WHERE id=? AND organization_id=? AND state='pending' AND mail_id IS NULL AND ${headSql(ctx, "(SELECT e.job_id FROM mail_import_entry e WHERE e.id=? AND e.organization_id=mail_attachment.organization_id)", "mail_attachment.organization_id")}) ON CONFLICT(entry_id,source_file_id) DO NOTHING`,
          ).bind(
            crypto.randomUUID(),
            orgId,
            entryId,
            file.id,
            id,
            file.sha256,
            file.size,
            id,
            orgId,
            entryId,
          ),
        ]).catch(() => undefined); // The owned binding below must positively prove a lost commit.
        const [binding] = await ctx.db
          .select({ file: mailAttachment })
          .from(mailImportFile)
          .innerJoin(
            mailAttachment,
            and(
              eq(mailAttachment.id, mailImportFile.attachmentId),
              eq(mailAttachment.organizationId, orgId),
            ),
          )
          .where(
            and(
              eq(mailImportFile.entryId, entryId),
              eq(mailImportFile.organizationId, orgId),
              eq(mailImportFile.sourceFileId, file.id),
            ),
          )
          .limit(1);
        if (
          !binding ||
          binding.file.archiveId !== file.id ||
          binding.file.objectKey !== content.attempt.objectKey ||
          binding.file.sha256 !== file.sha256 ||
          binding.file.size !== file.size ||
          binding.file.filename !== file.filename ||
          binding.file.type !== file.type ||
          binding.file.disposition !== file.disposition ||
          binding.file.contentId !== file.contentId ||
          binding.file.state !== "pending" ||
          binding.file.mailId !== null
        )
          throw conflict();
      }
    }
    await sourceMappingExecutionStatement(
      env,
      ctx.mapping,
      `UPDATE mail_import_entry SET publication_cursor=?,publication_bytes=publication_bytes+?
      WHERE id=? AND organization_id=? AND job_id=? AND state='importing' AND publication_attempt=? AND publication_cursor=?
      AND EXISTS (SELECT 1 FROM mail_import_job WHERE id=? AND organization_id=? AND state='active') AND ${headSql(ctx, "mail_import_entry.job_id", "mail_import_entry.organization_id")}
      AND EXISTS (SELECT 1 FROM mail_original WHERE id=mail_import_entry.publication_original_id AND organization_id=? AND (state='ready' OR (state='pending' AND attempt=?)))`,
    )
      .bind(
        ctx.entry.publicationCursor + page.length,
        page.reduce((sum, file) => sum + file.size + file.metadata.size, 0),
        entryId,
        orgId,
        jobId,
        attempt,
        ctx.entry.publicationCursor,
        jobId,
        orgId,
        orgId,
        attempt,
      )
      .run();
    return receipt(ctx, orgId, files.length);
  }
  const active = `e.id=? AND e.organization_id=? AND e.job_id=? AND e.state='importing' AND e.publication_attempt=? AND e.publication_cursor=? AND e.publication_bytes=? AND j.state='active' AND ${headSql(ctx, "e.job_id", "e.organization_id")}`;
  const activeValues = [entryId, orgId, jobId, attempt, files.length, ctx.metadata.logicalBytes];
  if (original.state === "ready") {
    await env.DB.batch([
      sourceMappingExecutionStatement(
        env,
        ctx.mapping,
        `UPDATE mail_import_entry AS e SET state='duplicate',mail_id=?,reason=NULL WHERE ${active.replace("j.state='active'", "EXISTS (SELECT 1 FROM mail_import_job j WHERE j.id=e.job_id AND j.organization_id=e.organization_id AND j.state='active')")}
       AND EXISTS (SELECT 1 FROM mail_original o JOIN mail m ON m.id=o.mail_id AND m.organization_id=o.organization_id AND m.mailbox_id=o.mailbox_id WHERE o.id=e.publication_original_id AND o.organization_id=e.organization_id AND o.state='ready' AND o.mail_id=?)`,
      ).bind(original.mailId, ...activeValues, original.mailId),
      sourceMappingExecutionStatement(
        env,
        ctx.mapping,
        `UPDATE mail_attachment SET state='deleted' WHERE organization_id=? AND mail_id IS NULL AND state='pending' AND id IN (SELECT attachment_id FROM mail_import_file WHERE entry_id=? AND organization_id=?) AND EXISTS (SELECT 1 FROM mail_import_entry WHERE id=? AND organization_id=? AND state='duplicate' AND ${headSql(ctx, "mail_import_entry.job_id", "mail_import_entry.organization_id")})`,
      ).bind(orgId, entryId, orgId, entryId, orgId),
    ]);
    const result = await receipt(ctx, orgId, files.length);
    if (result.state === "preparing") throw conflict();
    return result;
  }
  // Recheck the large MIME's selected immutable receipt, without reparsing it.
  await sealedImportReference(ctx, env, orgId, "mime", null, wire.eml);
  const target = ctx.mapping?.projection.category,
    categoryPlan = ctx.mapping
      ? target
        ? {
            id: target.id,
            name: target.name,
            description: target.description,
            color: target.color,
            create: false,
          }
        : null
      : await categoryFor(ctx, orgId, wire.category),
    effectiveWire = ctx.mapping
      ? { ...wire, message: { ...wire.message, ...ctx.mapping.projection.state } }
      : wire,
    row = mailValues(ctx, original, effectiveWire, categoryPlan?.id ?? null);
  const attached = `SELECT count(*) FROM mail_import_file f JOIN mail_attachment a ON a.id=f.attachment_id AND a.organization_id=f.organization_id
    JOIN mail_import_object b ON b.entry_id=f.entry_id AND b.organization_id=f.organization_id AND b.role='attachment' AND b.source_id=f.source_file_id
    JOIN mail_import_object_attempt r ON r.id=b.current_attempt_id AND r.object_id=b.id AND r.organization_id=b.organization_id
    WHERE f.entry_id=e.id AND f.organization_id=e.organization_id AND a.state='pending' AND a.mail_id IS NULL AND a.archive_id=f.source_file_id
    AND f.size=a.size AND f.sha256=a.sha256 AND b.size=a.size AND b.sha256=a.sha256 AND b.state='ready' AND r.state='ready' AND r.object_key=a.object_key AND r.etag IS NOT NULL AND r.version IS NOT NULL`;
  const authority = `FROM mail_import_entry e JOIN mail_import_job j ON j.id=e.job_id AND j.organization_id=e.organization_id
      JOIN mail_original o ON o.id=e.publication_original_id AND o.organization_id=e.organization_id
      WHERE ${active} AND o.id=? AND o.state='pending' AND o.attempt=e.publication_attempt AND (${attached})=? ${ctx.kind === "source" ? "AND NOT EXISTS(SELECT 1 FROM mail_original other JOIN mail existing ON existing.id=other.mail_id AND existing.organization_id=other.organization_id AND existing.mailbox_id=other.mailbox_id WHERE other.organization_id=o.organization_id AND other.mailbox_id=o.mailbox_id AND other.sha256=o.sha256 AND other.state='ready' AND other.id!=o.id)" : ""}`;
  const authorityValues = [...activeValues, original.id, files.length];
  const categoryStatements = categoryPlan?.create
    ? [
        sourceMappingExecutionStatement(
          env,
          ctx.mapping,
          `INSERT INTO mail_category(id,organization_id,name,description,color) SELECT ?,?,?,?,? ${authority} ON CONFLICT DO NOTHING`,
        ).bind(
          categoryPlan.id,
          orgId,
          categoryPlan.name,
          categoryPlan.description,
          categoryPlan.color,
          ...authorityValues,
        ),
      ]
    : [];
  await env.DB.batch([
    ...categoryStatements,
    sourceMappingExecutionStatement(
      env,
      ctx.mapping,
      `INSERT INTO mail(${row.map(([key]) => `"${key}"`).join(",")}) SELECT ${row.map(() => "?").join(",")}
      ${authority} ${categoryPlan ? "AND EXISTS (SELECT 1 FROM mail_category WHERE id=? AND organization_id=? AND name=? AND description=? AND color=?)" : ""}`,
    ).bind(
      ...row.map(([, value]) => value),
      ...authorityValues,
      ...(categoryPlan
        ? [categoryPlan.id, orgId, categoryPlan.name, categoryPlan.description, categoryPlan.color]
        : []),
    ),
    sourceMappingExecutionStatement(
      env,
      ctx.mapping,
      `UPDATE mail_attachment SET mail_id=?,state='ready' WHERE organization_id=? AND state='pending' AND mail_id IS NULL
      AND id IN (SELECT attachment_id FROM mail_import_file WHERE entry_id=? AND organization_id=?)
      AND EXISTS (SELECT 1 FROM mail_original o JOIN mail m ON m.id=o.candidate_mail_id AND m.organization_id=o.organization_id AND m.mailbox_id=o.mailbox_id
      WHERE o.id=? AND o.organization_id=? AND o.state='pending' AND o.attempt=? AND ${headSql(ctx, "(SELECT e.job_id FROM mail_import_entry e WHERE e.id=?)", "o.organization_id")})`,
    ).bind(original.candidateMailId, orgId, entryId, orgId, original.id, orgId, attempt, entryId),
    sourceMappingExecutionStatement(
      env,
      ctx.mapping,
      `UPDATE mail_original SET state='ready',mail_id=candidate_mail_id,lease_until=0 WHERE id=? AND organization_id=? AND state='pending' AND attempt=?
      AND EXISTS (SELECT 1 FROM mail WHERE id=mail_original.candidate_mail_id AND organization_id=mail_original.organization_id AND mailbox_id=mail_original.mailbox_id) AND ${headSql(ctx, "(SELECT e.job_id FROM mail_import_entry e WHERE e.id=?)", "mail_original.organization_id")}`,
    ).bind(original.id, orgId, attempt, entryId),
    sourceMappingExecutionStatement(
      env,
      ctx.mapping,
      `UPDATE mail_import_entry SET state='imported',mail_id=?,reason=NULL WHERE id=? AND organization_id=? AND job_id=? AND state='importing' AND publication_attempt=?
      AND EXISTS (SELECT 1 FROM mail_original WHERE id=? AND organization_id=? AND attempt=? AND state='ready' AND mail_id=?) AND ${headSql(ctx, "mail_import_entry.job_id", "mail_import_entry.organization_id")}`,
    ).bind(
      original.candidateMailId,
      entryId,
      orgId,
      jobId,
      attempt,
      original.id,
      orgId,
      attempt,
      original.candidateMailId,
    ),
  ]).catch(async () => {
    const result = await receipt(ctx, orgId, files.length).catch(() => null);
    if (result?.state !== "imported") throw unavailable();
  });
  const result = await receipt(ctx, orgId, files.length);
  if (result.state !== "imported") throw conflict();
  return result;
}

export async function publishSnapshot(
  env: AppBindings,
  orgId: string,
  jobId: string,
  entryId: string,
) {
  assertLiveService(env);
  const ctx = await importObjectContext(env, orgId, jobId, entryId);
  try {
    return await publishSnapshotWork(env, orgId, jobId, entryId, ctx);
  } catch (error) {
    const status = error instanceof HTTPException ? error.status : 500;
    if ([409, 422, 500, 503].includes(status))
      await sourceMappingExecutionStatement(
        env,
        ctx.mapping,
        `UPDATE mail_import_entry SET state=?,reason=CASE WHEN protocol_version=3 AND (source_snapshot_verified=0 OR source_metadata_verified=0) AND reason IS NOT NULL THEN reason ELSE ? END WHERE id=? AND organization_id=? AND job_id=? AND protocol_version IN (2,3) AND state IN ('pending','failed','importing') AND EXISTS (SELECT 1 FROM mail_import_job WHERE id=? AND organization_id=? AND ((source='portable' AND source_journal_id IS NULL AND mail_import_entry.protocol_version=2) OR (source_journal_id IS NOT NULL AND mail_import_entry.protocol_version=3)) AND state='active') AND ${headSql(ctx, "mail_import_entry.job_id", "mail_import_entry.organization_id")}`,
      )
        .bind(
          status === 422 ? "rejected" : "failed",
          status === 422
            ? "invalid_snapshot"
            : status === 409
              ? "publication_conflict"
              : "publication_unavailable",
          entryId,
          orgId,
          jobId,
          jobId,
          orgId,
        )
        .run()
        .catch(() => undefined);
    throw error;
  }
}
