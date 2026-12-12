import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { invoiceEvidenceSchema } from "./mail-extraction.ts";

const id = z.string().min(1).max(64);
export const mailInvoiceFactsReasonSchema = z.enum([
  "pending",
  "processing",
  "unavailable",
  "invalid_binding",
  "incomplete_source",
  "invalid_source",
  "invalid_date",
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
  "missing_evidence",
  "invalid_evidence",
  "stale_evidence",
  "low_confidence",
  "budget_wait",
  "budget_unavailable",
  "extraction_admission_unavailable",
  "attempts_exhausted",
  "consumer_or_source_changed",
  "invalid_job",
]);
export const mailInvoiceFactsSchema = z.object({
  mailId: id,
  extractionId: id.nullable(),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  state: z.enum(["pending", "processing", "ready", "unknown"]),
  reason: mailInvoiceFactsReasonSchema.nullable(),
  evidence: invoiceEvidenceSchema.nullable(),
  nextAttemptAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  reviewRequired: z.literal(true),
});
const params = z.object({ id });
export const requestMailInvoiceFacts = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/invoice-facts",
  params,
  maxRequestBytes: 1024,
  body: z.object({ extractionId: id.optional() }),
  response: z.object({ facts: mailInvoiceFactsSchema }),
});
/** Reading a receipt never admits interest, charges admission or calls inference. */
export const getMailInvoiceFacts = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/invoice-facts",
  params,
  query: z.object({ extractionId: id.optional() }),
  response: z.object({ facts: mailInvoiceFactsSchema }),
});
export type MailInvoiceFacts = z.output<typeof mailInvoiceFactsSchema>;
