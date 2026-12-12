import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  mailInvoiceFactsReasonSchema,
  type MailInvoiceFacts,
} from "../core/contracts/mail-invoice-facts.ts";
import { invoiceEvidenceForReview } from "../core/mail-extraction.ts";
import { createDb } from "./db/client.ts";
import { mailExtraction } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import {
  currentExtractionSource,
  ensureManualExtraction,
  ownedExtraction,
  processMailExtractions,
} from "./mail-extraction-jobs.ts";
import { ownedMail } from "./mail-service.ts";
import { assertLiveService } from "./recovery-mode.ts";

type Selection = { extractionId?: string };
function reason(value: unknown): MailInvoiceFacts["reason"] {
  const parsed = mailInvoiceFactsReasonSchema.safeParse(value);
  return parsed.success ? parsed.data : "unavailable";
}
async function selectedMail(env: AppBindings, organizationId: string, mailId: string) {
  assertLiveService(env);
  const message = await ownedMail(createDb(env.DB), organizationId, mailId);
  if (message.folder === "drafts" || message.originFolder === "drafts")
    throw new HTTPException(422, { message: "Choose a received or sent message." });
}
async function selectedJob(env: AppBindings, organizationId: string, mailId: string, id: string) {
  const job = await ownedExtraction(env, organizationId, id);
  if (job.mailId !== mailId) throw new HTTPException(404, { message: "Extraction not found." });
  return job;
}

/** Private review only. This service has no action-enqueue or external task-write port. */
export async function requestMailInvoiceFactsForReview(
  env: AppBindings,
  organizationId: string,
  userId: string,
  mailId: string,
  input: Selection,
): Promise<MailInvoiceFacts> {
  await selectedMail(env, organizationId, mailId);
  if (input.extractionId) {
    const expected = await selectedJob(env, organizationId, mailId, input.extractionId);
    if (expected.reason === "source_changed")
      throw new HTTPException(409, {
        message: "The source changed. Select the current message again.",
      });
  }
  const admitted = await ensureManualExtraction(
    env,
    organizationId,
    userId,
    mailId,
    input.extractionId,
  );
  if (admitted.state === "unknown")
    return readMailInvoiceFactsForReview(env, organizationId, mailId, input, admitted.reason);
  await processMailExtractions(env, {
    organizationId,
    jobIds: [admitted.job.id],
    limit: 1,
    manualRequest: { organizationId, userId, jobId: admitted.job.id },
  });
  return readMailInvoiceFactsForReview(env, organizationId, mailId, {
    extractionId: admitted.job.id,
  });
}

/** GET recovery is strictly read-only, including pending and terminal unknown work. */
export async function readMailInvoiceFactsForReview(
  env: AppBindings,
  organizationId: string,
  mailId: string,
  input: Selection,
  admissionReason?: string,
): Promise<MailInvoiceFacts> {
  await selectedMail(env, organizationId, mailId);
  const initialSource = await currentExtractionSource(env, organizationId, mailId),
    id = input.extractionId ?? (initialSource.state === "ready" ? initialSource.id : null);
  const [job] = id
    ? await createDb(env.DB)
        .select()
        .from(mailExtraction)
        .where(and(eq(mailExtraction.organizationId, organizationId), eq(mailExtraction.id, id)))
        .limit(1)
    : [];
  if (input.extractionId && !job)
    throw new HTTPException(404, { message: "Extraction not found." });
  if (job && job.mailId !== mailId)
    throw new HTTPException(404, { message: "Extraction not found." });
  // Resolve the full owned source after the evidence read. IDs and old cache
  // state never establish source compatibility or usefulness on their own.
  const source = await currentExtractionSource(env, organizationId, mailId);
  const facts: MailInvoiceFacts = {
    mailId,
    extractionId: job?.id ?? null,
    revision: job && Number.isSafeInteger(job.revision) && job.revision >= 0 ? job.revision : null,
    state: "unknown",
    reason: admissionReason ? reason(admissionReason) : "missing_evidence",
    evidence: null,
    nextAttemptAt: null,
    reviewRequired: true,
  };
  if (source.state === "unknown") return { ...facts, reason: reason(source.reason) };
  if (job && job.id !== source.id) return { ...facts, reason: "source_changed" };
  if (!job) return facts;
  if (!job.sourceComplete) return { ...facts, reason: "incomplete_source" };
  if (
    job.sourceSubject !== source.sourceSubject ||
    job.sourceBody !== source.sourceBody ||
    job.sourceReceivedAt !== source.sourceReceivedAt
  )
    return { ...facts, reason: "source_changed" };
  if (
    job.contentSha256 !== source.binding.contentSha256 ||
    job.sourceSha256 !== source.binding.sourceSha256 ||
    job.sourceIdentity !== (source.binding.sourceSha256 ?? "none") ||
    job.schemaRevision !== source.binding.schemaRevision ||
    job.adapterRevision !== source.binding.adapterRevision ||
    job.model !== source.binding.model ||
    job.referenceDate !== source.binding.referenceDate
  )
    return { ...facts, reason: "stale_evidence" };
  if (facts.revision === null) return { ...facts, reason: "invalid_job" };
  if (job.state !== "ready")
    return {
      ...facts,
      state: job.state,
      reason: reason(job.reason ?? job.state),
      nextAttemptAt:
        (job.state === "pending" || job.state === "processing") &&
        Number.isSafeInteger(job.nextAttemptAt) &&
        job.nextAttemptAt >= 0
          ? job.nextAttemptAt
          : null,
    };
  const reviewed = invoiceEvidenceForReview(job.evidence, {
    binding: source.binding,
    text: source.text,
    complete: true,
    truncated: false,
  });
  if (reviewed.state === "unknown") return { ...facts, reason: reviewed.reason };
  return { ...facts, state: "ready", reason: null, evidence: reviewed.evidence };
}
