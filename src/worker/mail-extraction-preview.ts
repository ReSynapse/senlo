import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  invoicePreviewReasonSchema,
  type InvoicePreview,
} from "../core/contracts/mail-extraction-preview.ts";
import {
  invoiceConditionSchema,
  invoiceEvidenceSchema,
} from "../core/contracts/mail-extraction.ts";
import { invoiceConditionOutcome } from "../core/mail-extraction.ts";
import { categoryForwardOutcome, matchesForwardConditions } from "../core/mail-forwarding.ts";
import { createDb } from "./db/client.ts";
import { mailExtraction } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { ownedForwardRule } from "./mail-forwarding.ts";
import { ownedMail } from "./mail-service.ts";
import {
  currentExtractionSource,
  ensureManualExtraction,
  ownedExtraction,
  processMailExtractions,
} from "./mail-extraction-jobs.ts";
import { assertLiveService } from "./recovery-mode.ts";

function reason(value: unknown): InvoicePreview["reason"] {
  const known = invoicePreviewReasonSchema.safeParse(value);
  return known.success ? known.data : "unavailable";
}
async function previewScope(
  env: AppBindings,
  orgId: string,
  ruleId: string,
  revision: number,
  mailId: string,
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    rule = await ownedForwardRule(db, orgId, ruleId);
  if (rule.revision !== revision)
    throw new HTTPException(409, {
      message: "The rule changed. Refresh forwarding before testing it.",
    });
  const condition = invoiceConditionSchema.safeParse(rule.invoiceCondition);
  if (!condition.success)
    throw new HTTPException(422, { message: "Save an invoice condition before testing it." });
  const message = await ownedMail(db, orgId, mailId);
  if (message.mailboxId !== rule.mailboxId)
    throw new HTTPException(404, { message: "Message not found." });
  if (message.originFolder === "drafts" || message.folder === "drafts")
    throw new HTTPException(422, { message: "Choose a received or sent message." });
  return { rule, condition: condition.data, message };
}

/** Private analysis only: this module has no forwarding-enqueue or action port. */
export async function requestSavedInvoicePreview(
  env: AppBindings,
  orgId: string,
  userId: string,
  ruleId: string,
  input: { revision: number; mailId: string; extractionId?: string },
): Promise<InvoicePreview> {
  const selected = await previewScope(env, orgId, ruleId, input.revision, input.mailId);
  if (input.extractionId) {
    // Check ownership before comparing source bindings, so a foreign or wrong-mail
    // identifier never becomes a source-existence oracle or new inference request.
    const expected = await ownedExtraction(env, orgId, input.extractionId);
    if (expected.mailId !== input.mailId)
      throw new HTTPException(404, { message: "Extraction not found." });
    if (expected.reason === "source_changed")
      throw new HTTPException(409, {
        message: "The preview source changed. Select the current message again.",
      });
  }
  if (
    !matchesForwardConditions(selected.rule.conditions, {
      from: selected.message.from,
      to: selected.message.envelopeTo ?? selected.message.to,
      subject: selected.message.subject,
      text: selected.message.text,
    })
  )
    return readSavedInvoicePreview(env, orgId, ruleId, input);
  const admitted = await ensureManualExtraction(
    env,
    orgId,
    userId,
    input.mailId,
    input.extractionId,
  );
  if (admitted.state === "ready") {
    await processMailExtractions(env, {
      jobIds: [admitted.job.id],
      organizationId: orgId,
      limit: 1,
      manualRequest: { organizationId: orgId, userId, jobId: admitted.job.id },
    });
    return readSavedInvoicePreview(env, orgId, ruleId, { ...input, extractionId: admitted.job.id });
  }
  return readSavedInvoicePreview(env, orgId, ruleId, input, admitted.reason);
}

/** Reading a pending/lost receipt never admits or dispatches work. */
export async function readSavedInvoicePreview(
  env: AppBindings,
  orgId: string,
  ruleId: string,
  input: { revision: number; mailId: string; extractionId?: string },
  admissionReason?: string,
): Promise<InvoicePreview> {
  const initial = await previewScope(env, orgId, ruleId, input.revision, input.mailId),
    source = await currentExtractionSource(env, orgId, input.mailId),
    extractionId = input.extractionId ?? (source.state === "ready" ? source.id : null);
  let job: Awaited<ReturnType<typeof ownedExtraction>> | null = null;
  if (extractionId) {
    const [exists] = await createDb(env.DB)
      .select({ id: mailExtraction.id })
      .from(mailExtraction)
      .where(and(eq(mailExtraction.id, extractionId), eq(mailExtraction.organizationId, orgId)))
      .limit(1);
    if (exists) job = await ownedExtraction(env, orgId, extractionId);
    else if (input.extractionId) throw new HTTPException(404, { message: "Extraction not found." });
  }
  if (job && job.mailId !== input.mailId)
    throw new HTTPException(404, { message: "Extraction not found." });
  // Re-read the saved revision after any inference/read await. A result cannot
  // attach to a rule edited while its provider call was pending.
  const current = await previewScope(env, orgId, ruleId, input.revision, input.mailId),
    currentSource = await currentExtractionSource(env, orgId, input.mailId);
  const result: InvoicePreview = {
    ruleId,
    ruleRevision: current.rule.revision,
    mailId: current.message.id,
    extractionId: job?.id ?? null,
    state: "unknown",
    outcome: "unknown",
    reason: admissionReason ? reason(admissionReason) : "missing_evidence",
    condition: current.condition,
    evidence: null,
    nextAttemptAt: null,
    reviewRequired: true,
  };
  if (JSON.stringify(initial.condition) !== JSON.stringify(current.condition))
    return { ...result, reason: "rule_changed" };
  if (currentSource.state === "unknown") return { ...result, reason: reason(currentSource.reason) };
  if (job && currentSource.id !== job.id) return { ...result, reason: "source_changed" };
  const fieldsMatch = matchesForwardConditions(current.rule.conditions, {
    from: current.message.from,
    to: current.message.envelopeTo ?? current.message.to,
    subject: current.message.subject,
    text: current.message.text,
  });
  if (!fieldsMatch)
    return { ...result, state: "ready", outcome: "no_match", reason: "conditions_not_met" };
  if (!job) return result;
  if (job.state !== "ready")
    return {
      ...result,
      state: job.state,
      reason: reason(job.reason ?? job.state),
      nextAttemptAt:
        job.state === "pending" || job.state === "processing" ? job.nextAttemptAt : null,
    };
  const evidence = invoiceEvidenceSchema.safeParse(job.evidence);
  if (!evidence.success) return { ...result, reason: "invalid_evidence" };
  const facts = invoiceConditionOutcome(current.condition, evidence.data, {
    binding: currentSource.binding,
    text: currentSource.text,
    complete: true,
    truncated: false,
  });
  if (facts.outcome === "unknown") return { ...result, reason: reason(facts.reason) };
  const classification = categoryForwardOutcome(current.rule.categoryId, current.message);
  if (facts.outcome === "no_match" || classification.outcome === "no_match")
    return {
      ...result,
      state: "ready",
      outcome: "no_match",
      reason: null,
      evidence: evidence.data,
    };
  if (classification.outcome === "unknown")
    return {
      ...result,
      state: "ready",
      reason: reason(classification.reason),
      evidence: evidence.data,
    };
  return { ...result, state: "ready", outcome: "match", reason: null, evidence: evidence.data };
}
