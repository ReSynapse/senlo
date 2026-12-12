import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  mailNextStepsBindingSchema,
  type MailNextStepsReceipt,
} from "../core/contracts/mail-next-steps.ts";
import { mailInvoiceFactsReasonSchema } from "../core/contracts/mail-invoice-facts.ts";
import { sameDetailsBinding } from "../core/mail-details.ts";
import { validMailNextSteps } from "../core/mail-next-steps.ts";
import { createDb } from "./db/client.ts";
import { mailExtraction } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import {
  currentExtractionSource,
  ensureManualExtraction,
  ownedExtraction,
  processMailExtractions,
} from "./mail-extraction-jobs.ts";
import { assertLiveService } from "./recovery-mode.ts";

type Selection = { extractionId?: string };
export async function readMailNextSteps(
  env: AppBindings,
  organizationId: string,
  mailId: string,
  input: Selection,
  admissionReason?: string,
): Promise<MailNextStepsReceipt> {
  assertLiveService(env);
  const initial = await currentExtractionSource(env, organizationId, mailId, "next-steps");
  const id = input.extractionId ?? (initial.state === "ready" ? initial.id : null);
  const [stored] = id
    ? await createDb(env.DB)
        .select()
        .from(mailExtraction)
        .where(
          and(
            eq(mailExtraction.id, id),
            eq(mailExtraction.organizationId, organizationId),
            eq(mailExtraction.mailId, mailId),
          ),
        )
        .limit(1)
    : [];
  if (input.extractionId && !stored)
    throw new HTTPException(404, { message: "Extraction not found." });
  if (stored && stored.schemaRevision !== "mail-next-steps-v1")
    throw new HTTPException(404, { message: "Extraction not found." });
  const job = stored ? await ownedExtraction(env, organizationId, stored.id) : null;
  const source = await currentExtractionSource(env, organizationId, mailId, "next-steps");
  const reason = (value: unknown) =>
    mailInvoiceFactsReasonSchema.safeParse(value).data ?? "unavailable";
  const receipt: MailNextStepsReceipt = {
    mailId,
    extractionId: job?.id ?? null,
    revision: job?.revision ?? null,
    state: "unknown",
    reason: admissionReason ? reason(admissionReason) : "missing_evidence",
    evidence: null,
    nextAttemptAt: null,
    reviewRequired: true,
  };
  if (source.state !== "ready") return { ...receipt, reason: reason(source.reason) };
  if (!job) return receipt;
  if (source.id !== job.id) return { ...receipt, reason: "source_changed" };
  if (job.state !== "ready")
    return {
      ...receipt,
      state: job.state,
      reason: reason(job.reason ?? job.state),
      nextAttemptAt:
        job.state === "pending" || job.state === "processing" ? job.nextAttemptAt : null,
    };
  const binding = mailNextStepsBindingSchema.safeParse(source.binding);
  if (
    !binding.success ||
    !validMailNextSteps(job.evidence, source.text) ||
    !sameDetailsBinding(job.evidence.binding, binding.data)
  )
    return { ...receipt, reason: "invalid_evidence" };
  return { ...receipt, state: "ready", reason: null, evidence: job.evidence };
}
export async function requestMailNextSteps(
  env: AppBindings,
  organizationId: string,
  userId: string,
  mailId: string,
  input: Selection,
) {
  assertLiveService(env);
  if (input.extractionId) await readMailNextSteps(env, organizationId, mailId, input);
  const admitted = await ensureManualExtraction(
    env,
    organizationId,
    userId,
    mailId,
    input.extractionId,
    "next-steps",
  );
  if (admitted.state !== "ready")
    return readMailNextSteps(env, organizationId, mailId, input, admitted.reason);
  await processMailExtractions(env, {
    organizationId,
    jobIds: [admitted.job.id],
    limit: 1,
    manualRequest: { organizationId, userId, jobId: admitted.job.id },
  });
  return readMailNextSteps(env, organizationId, mailId, { extractionId: admitted.job.id });
}
