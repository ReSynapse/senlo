import { z } from "zod";

export const MAX_INVOICE_AMOUNT_MINOR = 100_000_000_000;
/** Provisional review hints only. These scores never authorize automatic disclosure. */
export const INVOICE_REVIEW_MIN_CONFIDENCE = 0.95;
export const INVOICE_REVIEW_MAX_P_NULL = 0.05;

export const invoiceCurrencySchema = z.enum(["EUR", "USD", "GBP", "CHF"]);
export const invoiceAmountMinorSchema = z.number().int().min(0).max(MAX_INVOICE_AMOUNT_MINOR);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const referenceDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const year = Number(value.slice(0, 4)),
      month = Number(value.slice(5, 7)),
      day = Number(value.slice(8, 10));
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]!;
  }, "Use a valid calendar date.");

export const mailExtractionBindingSchema = z.strictObject({
  mailId: z.string().min(1).max(64),
  contentSha256: digest,
  sourceSha256: digest.nullable(),
  schemaRevision: z.literal("invoice-total-v1"),
  adapterRevision: z.literal("clairic-invoice-v1"),
  model: z.literal("@cf/cloudflare/clairic"),
  referenceDate,
});

/** Offsets address UTF-16 code units of the exact extraction input, with an exclusive end. */
export const extractionLiteralSchema = z
  .strictObject({
    text: z.string().min(1).max(4096),
    start: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    end: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  })
  .refine((value) => value.end - value.start === value.text.length, "Invalid literal range.");

/** Required provider fields contribute their minimum confidence and maximum pNull.
 * The adapter must preserve null as missing; neither guesses nor raw payloads belong here. */
export const invoiceFactsSchema = z.strictObject({
  amountMinor: invoiceAmountMinorSchema,
  currency: invoiceCurrencySchema,
  amountLiteral: extractionLiteralSchema,
  currencyLiteral: extractionLiteralSchema,
  context: extractionLiteralSchema,
  confidence: z.number().min(0).max(1),
  pNull: z.number().min(0).max(1),
});
export const invoiceEvidenceSchema = z.strictObject({
  binding: mailExtractionBindingSchema,
  facts: invoiceFactsSchema,
});
export const invoiceConditionSchema = z.strictObject({
  comparison: z.enum(["gt", "gte", "lt", "lte", "eq", "neq"]),
  amountMinor: invoiceAmountMinorSchema,
  currency: invoiceCurrencySchema,
  /** Provider calibration is unproven. A match is a human review hint, never permission to send. */
  mode: z.literal("review"),
});

export type MailExtractionBinding = z.output<typeof mailExtractionBindingSchema>;
export type ExtractionLiteral = z.output<typeof extractionLiteralSchema>;
export type InvoiceFacts = z.output<typeof invoiceFactsSchema>;
export type InvoiceEvidence = z.output<typeof invoiceEvidenceSchema>;
export type InvoiceCondition = z.output<typeof invoiceConditionSchema>;
