import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { invoiceConditionSchema, invoiceEvidenceSchema } from "./mail-extraction.ts";

const id = z.string().min(1).max(64);
export const invoicePreviewReasonSchema = z.enum([
  "pending",
  "processing",
  "unavailable",
  "invalid_binding",
  "incomplete_source",
  "invalid_source",
  "input_too_large",
  "source_changed",
  "provider_unavailable",
  "provider_timeout",
  "response_too_large",
  "invalid_response",
  "truncated",
  "missing_value",
  "invalid_score",
  "invalid_span",
  "ambiguous_amount",
  "unsupported_currency",
  "amount_disagreement",
  "unpaired_evidence",
  "invalid_condition",
  "missing_evidence",
  "invalid_evidence",
  "stale_evidence",
  "low_confidence",
  "budget_wait",
  "budget_unavailable",
  "capacity",
  "attempts_exhausted",
  "consumer_changed",
  "lease_expired",
  "rule_changed",
  "conditions_not_met",
  "category_pending",
  "category_changed",
  "category_low_confidence",
  "classification_unavailable",
  "classification_pending",
  "classification_changed",
  "destination_changed",
  "mail_unavailable",
  "cancelled",
]);
export const invoicePreviewSchema = z.object({
  ruleId: id,
  ruleRevision: z.number().int().min(0),
  mailId: id,
  extractionId: id.nullable(),
  state: z.enum(["pending", "processing", "ready", "unknown"]),
  outcome: z.enum(["match", "no_match", "unknown"]),
  reason: invoicePreviewReasonSchema.nullable(),
  condition: invoiceConditionSchema,
  evidence: invoiceEvidenceSchema.nullable(),
  nextAttemptAt: z.number().int().min(0).nullable(),
  reviewRequired: z.literal(true),
});
const params = z.object({ id });
export const requestInvoicePreview = defineEndpoint({
  method: "POST",
  path: "/api/mail-forwarding/rules/:id/preview",
  params,
  maxRequestBytes: 1024,
  body: z.object({ revision: z.number().int().min(0), mailId: id, extractionId: id.optional() }),
  response: z.object({ preview: invoicePreviewSchema }),
});
/** Read-only recovery never admits a new inference job or forwarding operation. */
export const getInvoicePreview = defineEndpoint({
  method: "GET",
  path: "/api/mail-forwarding/rules/:id/preview",
  params,
  query: z.object({
    revision: z.coerce.number().int().min(0),
    mailId: id,
    extractionId: id.optional(),
  }),
  response: z.object({ preview: invoicePreviewSchema }),
});
export type InvoicePreview = z.output<typeof invoicePreviewSchema>;
