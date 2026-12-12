import { and, asc, eq, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { HTTPException } from "hono/http-exception";
import { archiveSha256 } from "../core/archive-hash.ts";
import { sameExtractionBinding, validInvoiceFacts } from "../core/mail-extraction.ts";
import {
  mailDetailsBindingSchema,
  type MailDetailsBinding,
} from "../core/contracts/mail-details.ts";
import { sameDetailsBinding, validMailDetails } from "../core/mail-details.ts";
import { createDetailsRequest, extractMailDetails } from "./mail-details-provider.ts";
import {
  mailNextStepsBindingSchema,
  type MailNextStepsBinding,
} from "../core/contracts/mail-next-steps.ts";
import { validMailNextSteps } from "../core/mail-next-steps.ts";
import { createNextStepsRequest, extractMailNextSteps } from "./mail-next-steps-provider.ts";
import {
  invoiceEvidenceSchema,
  mailExtractionBindingSchema,
  type MailExtractionBinding,
} from "../core/contracts/mail-extraction.ts";
import { createDb } from "./db/client.ts";
import { mail, mailOriginal, mailExtraction } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { forwardExtractionConsumerSql } from "./forward-authority.ts";
import {
  createInvoiceExtractionRequest,
  extractInvoiceFacts,
  MAIL_EXTRACTION_INPUT_BYTES,
  type InvoiceExtractionResult,
  type MailExtractionProviderPort,
} from "./mail-extraction-provider.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { SECURITY_NOW_SQL } from "./account-security-clock.ts";
import { mailAiAllowed, mailAiEnabled } from "./mail-ai.ts";
import { mailExtractionProvider } from "./mail-extraction-binding.ts";
import { allOf } from "./sql-boolean.ts";

export type ExtractionProfile = "invoice" | "details" | "next-steps";
function profileForRevision(revision: string): ExtractionProfile | null {
  return revision === "invoice-total-v1"
    ? "invoice"
    : revision === "mail-details-v1"
      ? "details"
      : revision === "mail-next-steps-v1"
        ? "next-steps"
        : null;
}

export const EXTRACTION_MAX_ATTEMPTS = 3;
export const EXTRACTION_MAX_UNFINISHED = 20;
export const EXTRACTION_BUDGET_INTERVAL_MS = 864_000;
export const EXTRACTION_BUDGET_BURST = 3;
export const EXTRACTION_LEASE_MS = 45_000;
export const EXTRACTION_DEADLINE_MS = 15_000;
export const EXTRACTION_MANUAL_INTEREST_MS = 10 * 60_000;
const clock = sql.raw(SECURITY_NOW_SQL),
  dialect = new SQLiteSyncDialect(),
  maxInteger = Number.MAX_SAFE_INTEGER;
type Job = typeof mailExtraction.$inferSelect;
/** Server-owned context for one protected POST. Never persisted as background authority. */
export interface ManualExtractionRequest {
  organizationId: string;
  userId: string;
  jobId: string;
}
export interface ExtractionMessage {
  id: string;
  organizationId: string;
  subject: string;
  text: string;
  receivedAt: string;
  contentTruncated: boolean;
  receiptSha256: string | null;
  sourceSha256?: string | null;
}
export interface ExtractionSource {
  state: "ready";
  id: string;
  organizationId: string;
  mailId: string;
  binding: MailExtractionBinding | MailDetailsBinding | MailNextStepsBinding;
  text: string;
  sourceSubject: string;
  sourceBody: string;
  sourceReceivedAt: string;
  sourceComplete: true;
}
type SourceResult = ExtractionSource | { state: "unknown"; reason: string };

/** Exact, complete input construction. No ownership or action permission is inferred here. */
export function extractionSource(
  message: ExtractionMessage,
  profile: ExtractionProfile = "invoice",
): SourceResult {
  if (message.contentTruncated) return { state: "unknown", reason: "incomplete_source" };
  const text = `Subject: ${message.subject}\n\n${message.text}`;
  if (!text.isWellFormed()) return { state: "unknown", reason: "invalid_source" };
  if (text.length > MAIL_EXTRACTION_INPUT_BYTES)
    return { state: "unknown", reason: "input_too_large" };
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength > MAIL_EXTRACTION_INPUT_BYTES)
    return { state: "unknown", reason: "input_too_large" };
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(message.receivedAt))
    return { state: "unknown", reason: "invalid_date" };
  const instant = new Date(message.receivedAt);
  if (
    !Number.isFinite(instant.getTime()) ||
    instant.toISOString() !==
      (message.receivedAt.includes(".")
        ? message.receivedAt
        : message.receivedAt.replace(/Z$/, ".000Z"))
  )
    return { state: "unknown", reason: "invalid_date" };
  const parsed = (
    profile === "invoice"
      ? mailExtractionBindingSchema
      : profile === "details"
        ? mailDetailsBindingSchema
        : mailNextStepsBindingSchema
  ).safeParse({
    mailId: message.id,
    contentSha256: archiveSha256(bytes),
    sourceSha256: message.sourceSha256 === undefined ? message.receiptSha256 : message.sourceSha256,
    schemaRevision:
      profile === "invoice"
        ? "invoice-total-v1"
        : profile === "details"
          ? "mail-details-v1"
          : "mail-next-steps-v1",
    adapterRevision:
      profile === "invoice"
        ? "clairic-invoice-v1"
        : profile === "details"
          ? "clairic-details-v1"
          : "clairic-next-steps-v1",
    model: "@cf/cloudflare/clairic",
    referenceDate: instant.toISOString().slice(0, 10),
  });
  if (!parsed.success || !message.organizationId)
    return { state: "unknown", reason: "invalid_binding" };
  const admitted =
    profile === "invoice"
      ? createInvoiceExtractionRequest(parsed.data, { text, complete: true })
      : profile === "details"
        ? createDetailsRequest(parsed.data, { text, complete: true })
        : createNextStepsRequest(parsed.data, { text, complete: true });
  if (admitted.state === "unknown") return admitted;
  const binding = admitted.binding;
  return {
    state: "ready",
    id: archiveSha256(
      new TextEncoder().encode(
        JSON.stringify([
          message.organizationId,
          binding.mailId,
          binding.contentSha256,
          binding.sourceSha256,
          binding.schemaRevision,
          binding.adapterRevision,
          binding.model,
          binding.referenceDate,
        ]),
      ),
    ),
    organizationId: message.organizationId,
    mailId: message.id,
    binding,
    text,
    sourceSubject: message.subject,
    sourceBody: message.text,
    sourceReceivedAt: message.receivedAt,
    sourceComplete: true,
  };
}
function prepared(env: AppBindings, statement: SQL) {
  const query = dialect.sqlToQuery(statement);
  return env.DB.prepare(query.sql).bind(...query.params);
}
function administrator(orgId: string, userId: SQL | string) {
  return sql`EXISTS (SELECT 1 FROM member a WHERE a.organization_id=${orgId}
    AND a.user_id=${userId}
    AND (instr(','||a.role||',',',owner,')>0 OR instr(','||a.role||',',',admin,')>0))`;
}
function sourceGuard(source: ExtractionSource) {
  const digest = source.binding.sourceSha256;
  return sql`EXISTS (SELECT 1 FROM mail m WHERE ${allOf([
    sql`m.id=${source.mailId}`,
    sql`m.organization_id=${source.organizationId}`,
    sql`m.subject=${source.sourceSubject}`,
    sql`m.body=${source.sourceBody}`,
    sql`m.received_at=${source.sourceReceivedAt}`,
    sql`m.content_truncated=0`,
    sql`m.folder<>'drafts'`,
    sql`m.origin_folder<>'drafts'`,
    digest === null
      ? sql`(m.source<>'inbound' OR m.receipt_sha256 IS NULL) AND NOT EXISTS (SELECT 1 FROM mail_original o
          WHERE o.mail_id=m.id AND o.organization_id=m.organization_id AND o.state='ready')`
      : sql`(m.source<>'inbound' OR m.receipt_sha256=${digest})
          AND EXISTS (SELECT 1 FROM mail_original o WHERE o.mail_id=m.id
            AND o.organization_id=m.organization_id AND o.mailbox_id=m.mailbox_id
            AND o.state='ready' AND o.sha256=${digest}
            AND (m.source<>'inbound' OR (o.ingestion='inbound' AND o.mime_kind='original')))`,
  ])})`;
}
/** These statements join inbound publication after the retained original becomes ready.
 * A manual consumer can request inference, but this module never admits an action. */
export function extractionAdmissionStatements(
  env: AppBindings,
  source: ExtractionSource,
  manualUserId?: string,
) {
  assertLiveService(env);
  const user = manualUserId ?? null,
    interest = manualUserId ? sql`${clock}+${EXTRACTION_MANUAL_INTEREST_MS}` : sql`0`,
    permission = manualUserId
      ? administrator(source.organizationId, manualUserId)
      : sql`EXISTS (SELECT 1 FROM mail m WHERE m.id=${source.mailId}
          AND m.organization_id=${source.organizationId} AND m.source='inbound'
          AND m.is_demo=0 AND m.receipt_sha256=${source.binding.sourceSha256}
          AND EXISTS (SELECT 1 FROM mail_original o WHERE o.mail_id=m.id
            AND o.organization_id=m.organization_id AND o.state='ready' AND o.ingestion='inbound'))`;
  const statements = [
    prepared(
      env,
      sql`INSERT INTO mail_extraction
      (id,organization_id,mail_id,content_sha256,source_sha256,source_identity,schema_revision,
       adapter_revision,model,reference_date,source_subject,source_body,source_received_at,
       source_complete,manual_requested_by,manual_until,state,revision,attempts,next_attempt_at,
       lease_until,created_at,updated_at)
      SELECT ${source.id},${source.organizationId},${source.mailId},${source.binding.contentSha256},
        ${source.binding.sourceSha256},${source.binding.sourceSha256 ?? "none"},
        ${source.binding.schemaRevision},${source.binding.adapterRevision},${source.binding.model},
        ${source.binding.referenceDate},${source.sourceSubject},${source.sourceBody},
        ${source.sourceReceivedAt},1,${user},${interest},'pending',0,0,${clock},0,${clock},${clock}
      WHERE ${sourceGuard(source)} AND ${permission}
        AND (SELECT count(*) FROM mail_extraction WHERE organization_id=${source.organizationId}
          AND state IN ('pending','processing'))<${EXTRACTION_MAX_UNFINISHED}
      ON CONFLICT DO NOTHING`,
    ),
  ];
  if (manualUserId)
    statements.push(
      prepared(
        env,
        sql`UPDATE mail_extraction SET manual_requested_by=${manualUserId},
        manual_until=${interest} WHERE id=${source.id} AND organization_id=${source.organizationId}
        AND ${sourceGuard(source)} AND ${permission}`,
      ),
    );
  statements.push(
    prepared(
      env,
      sql`INSERT INTO mail_extraction_budget(organization_id,tat)
      SELECT ${source.organizationId},0 WHERE EXISTS (SELECT 1 FROM mail_extraction
        WHERE id=${source.id} AND organization_id=${source.organizationId})
      ON CONFLICT DO NOTHING`,
    ),
  );
  return { id: source.id, statements };
}
export async function currentExtractionSource(
  env: AppBindings,
  organizationId: string,
  mailId: string,
  profile: ExtractionProfile = "invoice",
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    [message] = await db
      .select()
      .from(mail)
      .where(and(eq(mail.id, mailId), eq(mail.organizationId, organizationId)))
      .limit(1);
  if (!message) throw new HTTPException(404, { message: "Message not found." });
  if (message.folder === "drafts" || message.originFolder === "drafts")
    return { state: "unknown" as const, reason: "invalid_source" };
  const [original] = await db
    .select({
      digest: mailOriginal.sha256,
      ingestion: mailOriginal.ingestion,
      mimeKind: mailOriginal.mimeKind,
    })
    .from(mailOriginal)
    .where(
      and(
        eq(mailOriginal.mailId, mailId),
        eq(mailOriginal.organizationId, organizationId),
        eq(mailOriginal.mailboxId, message.mailboxId),
        eq(mailOriginal.state, "ready"),
      ),
    )
    .limit(1);
  if (
    message.source === "inbound" &&
    (!original ||
      original.ingestion !== "inbound" ||
      original.mimeKind !== "original" ||
      original.digest !== message.receiptSha256)
  )
    return { state: "unknown" as const, reason: "source_changed" };
  return extractionSource({ ...message, sourceSha256: original?.digest ?? null }, profile);
}
export async function ensureManualExtraction(
  env: AppBindings,
  organizationId: string,
  userId: string,
  mailId: string,
  expectedExtractionId?: string,
  profile: ExtractionProfile = "invoice",
): Promise<{ state: "ready"; job: Job } | { state: "unknown"; reason: string }> {
  assertLiveService(env);
  const permission = await prepared(
    env,
    sql`SELECT 1 AS allowed WHERE ${administrator(organizationId, userId)}`,
  ).first();
  if (!permission)
    throw new HTTPException(403, { message: "Workspace administration is required." });
  const source = await currentExtractionSource(env, organizationId, mailId, profile);
  if (expectedExtractionId && (source.state !== "ready" || source.id !== expectedExtractionId))
    throw new HTTPException(409, {
      message: "The preview source changed. Select the current message again.",
    });
  if (source.state === "unknown") return source;
  if (!(await mailAiEnabled(env.DB, organizationId)))
    return { state: "unknown", reason: "provider_unavailable" };
  const admission = extractionAdmissionStatements(env, source, userId);
  await env.DB.batch(admission.statements);
  const [job] = await createDb(env.DB)
    .select()
    .from(mailExtraction)
    .where(and(eq(mailExtraction.id, source.id), eq(mailExtraction.organizationId, organizationId)))
    .limit(1);
  return job
    ? { state: "ready", job: await ownedExtraction(env, organizationId, job.id) }
    : { state: "unknown", reason: "extraction_admission_unavailable" };
}
export async function ownedExtraction(
  env: AppBindings,
  organizationId: string,
  id: string,
): Promise<Job> {
  assertLiveService(env);
  const [job] = await createDb(env.DB)
    .select()
    .from(mailExtraction)
    .where(and(eq(mailExtraction.id, id), eq(mailExtraction.organizationId, organizationId)))
    .limit(1);
  if (!job) throw new HTTPException(404, { message: "Extraction not found." });
  const profile = profileForRevision(job.schemaRevision);
  if (!profile) return { ...job, state: "unknown", reason: "invalid_binding", evidence: null };
  const source = await currentExtractionSource(env, organizationId, job.mailId, profile);
  if (
    source.state !== "ready" ||
    source.id !== job.id ||
    source.sourceSubject !== job.sourceSubject ||
    source.sourceBody !== job.sourceBody ||
    source.sourceReceivedAt !== job.sourceReceivedAt ||
    !job.sourceComplete
  )
    return { ...job, state: "unknown", reason: "source_changed", evidence: null };
  if (job.state === "ready") {
    if (profile === "next-steps") {
      const binding = mailNextStepsBindingSchema.safeParse(source.binding);
      return binding.success &&
        validMailNextSteps(job.evidence, source.text) &&
        sameDetailsBinding(job.evidence.binding, binding.data)
        ? job
        : { ...job, state: "unknown", reason: "invalid_evidence", evidence: null };
    }
    if (job.schemaRevision === "mail-details-v1") {
      const binding = mailDetailsBindingSchema.safeParse(
        source.state === "ready" ? source.binding : null,
      );
      return binding.success &&
        validMailDetails(job.evidence, source.text) &&
        sameDetailsBinding(job.evidence.binding, binding.data)
        ? job
        : { ...job, state: "unknown", reason: "invalid_evidence", evidence: null };
    }
    const evidence = invoiceEvidenceSchema.safeParse(job.evidence);
    if (
      !evidence.success ||
      !sameExtractionBinding(evidence.data.binding, source.binding) ||
      !validInvoiceFacts(evidence.data.facts, source.text)
    )
      return { ...job, state: "unknown", reason: "invalid_evidence", evidence: null };
  }
  return job;
}
function currentJobSource(row: Job) {
  const profile = profileForRevision(row.schemaRevision);
  if (!profile) return null;
  const source = extractionSource(
    {
      id: row.mailId,
      organizationId: row.organizationId,
      subject: row.sourceSubject,
      text: row.sourceBody,
      receivedAt: row.sourceReceivedAt,
      contentTruncated: !row.sourceComplete,
      receiptSha256: row.sourceSha256,
    },
    profile,
  );
  if (
    source.state !== "ready" ||
    source.id !== row.id ||
    source.binding.contentSha256 !== row.contentSha256 ||
    source.binding.schemaRevision !== row.schemaRevision ||
    source.binding.adapterRevision !== row.adapterRevision ||
    source.binding.model !== row.model ||
    source.binding.referenceDate !== row.referenceDate ||
    (source.binding.sourceSha256 ?? "none") !== row.sourceIdentity
  )
    return null;
  return source;
}
function consumer(env: AppBindings, row: Job, request?: ManualExtractionRequest) {
  const profile = profileForRevision(row.schemaRevision);
  const forwarding =
    !profile || profile === "next-steps"
      ? sql`0`
      : forwardExtractionConsumerSql(env, {
          jobId: row.id,
          organizationId: row.organizationId,
          mailId: row.mailId,
          profile,
        });
  if (!request || request.jobId !== row.id || request.organizationId !== row.organizationId)
    return forwarding;
  return sql`(EXISTS (SELECT 1 FROM mail_extraction x WHERE ${allOf([
    sql`x.id=${row.id}`,
    sql`x.organization_id=${row.organizationId}`,
    sql`x.manual_requested_by=${request.userId}`,
    sql`typeof(x.manual_until)='integer'`,
    sql`x.manual_until>${clock}`,
    sql`x.manual_until<=${maxInteger}`,
    administrator(row.organizationId, request.userId),
  ])}) OR ${forwarding})`;
}
function validBudget() {
  return sql`typeof(b.tat)='integer' AND b.tat>=0
    AND b.tat<=${maxInteger - EXTRACTION_BUDGET_INTERVAL_MS}
    AND typeof(${clock})='integer' AND ${clock}>=0
    AND ${clock}<=${maxInteger - EXTRACTION_BUDGET_INTERVAL_MS * EXTRACTION_BUDGET_BURST}`;
}
async function terminal(env: AppBindings, row: Job, reason: string) {
  await prepared(
    env,
    sql`UPDATE mail_extraction SET state='unknown',reason=${reason},evidence=NULL,
    attempt_token=NULL,lease_until=0,revision=revision+1,updated_at=${clock}
    WHERE id=${row.id} AND organization_id=${row.organizationId} AND revision=${row.revision}
      AND manual_requested_by IS ${row.manualRequestedBy} AND manual_until=${row.manualUntil}
      AND (state='pending' OR (state='processing' AND lease_until<=${clock}))`,
  ).run();
}
async function deadline(
  work: Promise<
    | InvoiceExtractionResult
    | Awaited<ReturnType<typeof extractMailDetails>>
    | Awaited<ReturnType<typeof extractMailNextSteps>>
  >,
): Promise<
  | InvoiceExtractionResult
  | Awaited<ReturnType<typeof extractMailDetails>>
  | Awaited<ReturnType<typeof extractMailNextSteps>>
  | { state: "unknown"; reason: "provider_timeout" }
> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<{ state: "unknown"; reason: "provider_timeout" }>((resolve) => {
        timer = setTimeout(
          () => resolve({ state: "unknown", reason: "provider_timeout" }),
          EXTRACTION_DEADLINE_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
/** Bounded pure-inference drain. It never enqueues, releases or sends an action. */
export async function processMailExtractions(
  env: AppBindings,
  options: {
    limit?: number;
    jobIds?: string[];
    organizationId?: string;
    provider?: MailExtractionProviderPort | null;
    manualRequest?: ManualExtractionRequest;
  } = {},
) {
  assertLiveService(env);
  const provider = options.provider === undefined ? mailExtractionProvider(env) : options.provider;
  const ids = options.jobIds === undefined ? undefined : [...new Set(options.jobIds)];
  if (ids && ids.length > 20)
    throw new Error("A targeted extraction batch supports at most 20 job IDs.");
  const manualRequest = options.manualRequest ? { ...options.manualRequest } : undefined;
  if (manualRequest) {
    if (
      !env.securityDispatch ||
      !manualRequest.userId ||
      !manualRequest.jobId ||
      !manualRequest.organizationId ||
      options.organizationId !== manualRequest.organizationId ||
      options.limit !== 1 ||
      ids?.length !== 1 ||
      ids[0] !== manualRequest.jobId
    )
      throw new HTTPException(403, { message: "Manual analysis requires its protected request." });
    await env.securityDispatch();
  }
  const result = { processed: 0, ready: 0, unknown: 0, waiting: 0 };
  if (ids && !ids.length) return result;
  const limit = Math.min(5, Math.max(1, Math.floor(options.limit ?? 5))),
    db = createDb(env.DB),
    due = await db
      .select()
      .from(mailExtraction)
      .where(
        and(
          or(
            and(eq(mailExtraction.state, "pending"), lte(mailExtraction.nextAttemptAt, clock)),
            and(eq(mailExtraction.state, "processing"), lte(mailExtraction.leaseUntil, clock)),
          ),
          // This candidate filter is not authority. It keeps manual-only work out
          // of cron scans while its interest is live, without starving arrivals.
          // Exact current forwarding/request authority is checked below and in SQL.
          manualRequest
            ? eq(mailExtraction.id, manualRequest.jobId)
            : sql`((typeof(${mailExtraction.manualUntil})='integer'
                AND ${mailExtraction.manualUntil}>=0 AND ${mailExtraction.manualUntil}<=${clock}) OR EXISTS (
                SELECT 1 FROM forward_delivery f, json_each(
                  CASE WHEN json_valid(f.matching_rules) THEN f.matching_rules ELSE '[]' END
                ) j WHERE f.organization_id=${mailExtraction.organizationId}
                  AND f.mail_id=${mailExtraction.mailId} AND f.state='classifying'
                  AND (json_extract(CASE WHEN json_valid(j.value) THEN j.value ELSE '{}' END,
                    '$.extractionId')=${mailExtraction.id} OR json_extract(CASE WHEN json_valid(j.value) THEN j.value ELSE '{}' END,
                    '$.detailsExtractionId')=${mailExtraction.id})))`,
          ids ? inArray(mailExtraction.id, ids) : undefined,
          options.organizationId === undefined
            ? undefined
            : eq(mailExtraction.organizationId, options.organizationId),
        ),
      )
      .orderBy(asc(mailExtraction.nextAttemptAt), asc(mailExtraction.id))
      .limit(limit * EXTRACTION_MAX_UNFINISHED);
  const seen = new Set<string>();
  for (const row of due) {
    if (seen.has(row.organizationId) || result.processed >= limit) continue;
    seen.add(row.organizationId);
    result.processed++;
    if (
      !Number.isSafeInteger(row.revision) ||
      row.revision < 0 ||
      row.revision > maxInteger - 2 ||
      !Number.isSafeInteger(row.attempts) ||
      row.attempts < 0
    ) {
      await terminal(env, row, "invalid_job");
      result.unknown++;
      continue;
    }
    const source = currentJobSource(row);
    if (!source) {
      await terminal(env, row, "source_changed");
      result.unknown++;
      continue;
    }
    const eligible = await prepared(
      env,
      sql`SELECT 1 AS allowed WHERE ${sourceGuard(source)} AND ${consumer(env, row, manualRequest)}`,
    ).first();
    if (!eligible) {
      await terminal(env, row, "consumer_or_source_changed");
      result.unknown++;
      continue;
    }
    if (row.attempts >= EXTRACTION_MAX_ATTEMPTS) {
      await terminal(env, row, "attempts_exhausted");
      result.unknown++;
      continue;
    }
    // A workspace that turned AI off never sends this job's content (ADR 0176).
    if (!provider || !(await mailAiEnabled(env.DB, row.organizationId))) {
      await terminal(env, row, "provider_unavailable");
      result.unknown++;
      continue;
    }
    // The persisted manual-interest tuple is discovery metadata, never a grant
    // to cron. Its request-local proof must remain current before cost admission.
    if (manualRequest) await env.securityDispatch!();
    const token = crypto.randomUUID(),
      capacity = sql`${validBudget()} AND b.tat<=${clock}+${(EXTRACTION_BUDGET_BURST - 1) * EXTRACTION_BUDGET_INTERVAL_MS}`,
      jobGuard = allOf([
        sql`x.id=${row.id}`,
        sql`x.organization_id=${row.organizationId}`,
        sql`x.revision=${row.revision}`,
        sql`typeof(x.attempts)='integer'`,
        sql`x.attempts>=0`,
        sql`x.attempts<${EXTRACTION_MAX_ATTEMPTS}`,
        sql`((x.state='pending' AND x.next_attempt_at<=${clock}) OR (x.state='processing' AND x.lease_until<=${clock}))`,
        sourceGuard(source),
        consumer(env, row, manualRequest),
        mailAiAllowed(row.organizationId),
      ]);
    let charged: D1Result<Record<string, unknown>>[], claim: Job;
    try {
      charged = await env.DB.batch([
        prepared(
          env,
          sql`UPDATE mail_extraction_budget AS b SET tat=max(tat,${clock})+${EXTRACTION_BUDGET_INTERVAL_MS},claim_token=${token}
          WHERE organization_id=${row.organizationId} AND ${capacity}
            AND EXISTS (SELECT 1 FROM mail_extraction x WHERE ${jobGuard}) RETURNING organization_id,claim_token`,
        ),
        prepared(
          env,
          sql`UPDATE mail_extraction AS x SET state='processing',attempt_token=${token},attempts=attempts+1,
          revision=revision+1,lease_until=${clock}+${EXTRACTION_LEASE_MS},updated_at=${clock},reason=NULL
          WHERE ${jobGuard} AND EXISTS (SELECT 1 FROM mail_extraction_budget b
            WHERE b.organization_id=${row.organizationId} AND b.claim_token=${token}) RETURNING id`,
        ),
      ]);
    } catch {
      // The batch might have committed. Never dispatch or replay an unknown admission.
      result.unknown++;
      continue;
    }
    const budgetReceipt = charged[0]?.results[0],
      jobReceipt = charged[1]?.results[0];
    if (
      charged[0]?.results.length !== 1 ||
      charged[1]?.results.length !== 1 ||
      budgetReceipt?.organization_id !== row.organizationId ||
      budgetReceipt?.claim_token !== token ||
      jobReceipt?.id !== row.id
    ) {
      if (charged.some((receipt) => receipt.results.length !== 0)) {
        result.unknown++;
        continue;
      }
      const budget = await prepared(
        env,
        sql`SELECT CASE WHEN ${validBudget()} THEN 1 ELSE 0 END AS valid,
        max(0,b.tat-${(EXTRACTION_BUDGET_BURST - 1) * EXTRACTION_BUDGET_INTERVAL_MS}-${clock}) AS retry_ms
        FROM mail_extraction_budget b WHERE b.organization_id=${row.organizationId}`,
      ).first<{ valid: number; retry_ms: number }>();
      if (budget?.valid !== 1) {
        await terminal(env, row, "budget_unavailable");
        result.unknown++;
      } else {
        await prepared(
          env,
          sql`UPDATE mail_extraction SET state='pending',reason='budget_wait',
          next_attempt_at=${clock}+${Math.max(1000, Math.ceil(budget.retry_ms))},
          attempt_token=NULL,lease_until=0,revision=revision+1,updated_at=${clock}
          WHERE id=${row.id} AND organization_id=${row.organizationId} AND revision=${row.revision}
          AND (state='pending' OR (state='processing' AND lease_until<=${clock}))`,
        ).run();
        result.waiting++;
      }
      continue;
    }
    claim = await ownedExtraction(env, row.organizationId, row.id);
    if (
      claim.state !== "processing" ||
      claim.attemptToken !== token ||
      claim.revision !== row.revision + 1
    ) {
      result.unknown++;
      continue;
    }
    assertLiveService(env);
    if (manualRequest) await env.securityDispatch!();
    const answer = await deadline(
      row.schemaRevision === "mail-next-steps-v1"
        ? extractMailNextSteps(provider, source.binding, { text: source.text, complete: true })
        : row.schemaRevision === "mail-details-v1"
          ? extractMailDetails(provider, source.binding, { text: source.text, complete: true })
          : extractInvoiceFacts(provider, source.binding, { text: source.text, complete: true }),
    );
    assertLiveService(env);
    if (manualRequest) await env.securityDispatch!();
    const saved = await prepared(
      env,
      sql`UPDATE mail_extraction SET state=${answer.state},
      evidence=${answer.state === "ready" ? JSON.stringify(answer.evidence) : null},
      reason=${answer.state === "unknown" ? answer.reason : null},
      attempt_token=NULL,lease_until=0,revision=revision+1,updated_at=${clock}
      WHERE id=${row.id} AND organization_id=${row.organizationId} AND state='processing'
        AND attempt_token=${token} AND revision=${claim.revision} AND lease_until>${clock}
        AND ${sourceGuard(source)} AND ${consumer(env, row, manualRequest)} RETURNING id`,
    ).all();
    if (saved.results.length) result[answer.state]++;
    else {
      // A denial-only terminal write cannot publish a stale provider result.
      await prepared(
        env,
        sql`UPDATE mail_extraction SET state='unknown',reason='consumer_or_source_changed',
        evidence=NULL,attempt_token=NULL,lease_until=0,revision=revision+1,updated_at=${clock}
        WHERE id=${row.id} AND organization_id=${row.organizationId} AND state='processing'
          AND attempt_token=${token} AND revision=${claim.revision}`,
      ).run();
      result.unknown++;
    }
  }
  return result;
}
