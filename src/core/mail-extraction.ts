import {
  INVOICE_REVIEW_MAX_P_NULL,
  INVOICE_REVIEW_MIN_CONFIDENCE,
  MAX_INVOICE_AMOUNT_MINOR,
  extractionLiteralSchema,
  invoiceConditionSchema,
  invoiceEvidenceSchema,
  invoiceFactsSchema,
  mailExtractionBindingSchema,
  type ExtractionLiteral,
  type InvoiceEvidence,
} from "./contracts/mail-extraction.ts";
import { isCurrentIsoCurrencyCode } from "./iso-currency-codes.ts";

/** Exact bindings are required even when two inputs happen to contain the same total. */
export function sameExtractionBinding(left: unknown, right: unknown): boolean {
  const first = mailExtractionBindingSchema.safeParse(left),
    second = mailExtractionBindingSchema.safeParse(right);
  if (!first.success || !second.success) return false;
  return (
    first.data.mailId === second.data.mailId &&
    first.data.contentSha256 === second.data.contentSha256 &&
    first.data.sourceSha256 === second.data.sourceSha256 &&
    first.data.schemaRevision === second.data.schemaRevision &&
    first.data.adapterRevision === second.data.adapterRevision &&
    first.data.model === second.data.model &&
    first.data.referenceDate === second.data.referenceDate
  );
}

function splitsSurrogatePair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  const before = text.charCodeAt(offset - 1),
    after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

export function validExtractionLiteral(value: unknown, text: string): boolean {
  const parsed = extractionLiteralSchema.safeParse(value);
  if (!parsed.success || typeof text !== "string") return false;
  const literal = parsed.data;
  return (
    literal.end <= text.length &&
    !splitsSurrogatePair(text, literal.start) &&
    !splitsSurrogatePair(text, literal.end) &&
    text.slice(literal.start, literal.end) === literal.text
  );
}

/** All initially supported currencies have two decimal places. No rounding or conversion.
 * A lone separator followed by three digits is ambiguous and remains unknown. */
export function parseInvoiceAmountMinor(text: string): number | null {
  if (typeof text !== "string" || text.length === 0 || text.length > 64) return null;
  let whole: string,
    fraction = "00";
  if (/^(?:0|[1-9]\d*)$/.test(text)) whole = text;
  else if (/^(?:0|[1-9]\d*)[.,]\d{2}$/.test(text)) {
    whole = text.slice(0, -3);
    fraction = text.slice(-2);
  } else if (/^[1-9]\d{0,2}(?:,\d{3})+\.\d{2}$/.test(text)) {
    whole = text.slice(0, -3).replaceAll(",", "");
    fraction = text.slice(-2);
  } else if (/^[1-9]\d{0,2}(?:\.\d{3})+,\d{2}$/.test(text)) {
    whole = text.slice(0, -3).replaceAll(".", "");
    fraction = text.slice(-2);
  } else if (/^[1-9]\d{0,2}(?:,\d{3}){2,}$/.test(text)) whole = text.replaceAll(",", "");
  else if (/^[1-9]\d{0,2}(?:\.\d{3}){2,}$/.test(text)) whole = text.replaceAll(".", "");
  else return null;
  const amount = Number(whole) * 100 + Number(fraction);
  return Number.isSafeInteger(amount) && amount <= MAX_INVOICE_AMOUNT_MINOR ? amount : null;
}

function contains(context: ExtractionLiteral, literal: ExtractionLiteral): boolean {
  return context.start <= literal.start && context.end >= literal.end;
}

/** Validate the amount/currency pair against one literal context, never inferred currency. */
export function validInvoiceFacts(value: unknown, text: string): boolean {
  const parsed = invoiceFactsSchema.safeParse(value);
  if (!parsed.success) return false;
  const facts = parsed.data;
  if (
    !validExtractionLiteral(facts.amountLiteral, text) ||
    !validExtractionLiteral(facts.currencyLiteral, text) ||
    !validExtractionLiteral(facts.context, text) ||
    !contains(facts.context, facts.amountLiteral) ||
    !contains(facts.context, facts.currencyLiteral) ||
    facts.currencyLiteral.text !== facts.currency ||
    parseInvoiceAmountMinor(facts.amountLiteral.text) !== facts.amountMinor
  )
    return false;
  const beforeCurrency = text.slice(0, facts.currencyLiteral.start).match(/.$/u)?.[0] ?? "",
    afterCurrency = text.slice(facts.currencyLiteral.end).match(/^./u)?.[0] ?? "";
  if (/[\p{L}\p{N}_]/u.test(beforeCurrency) || /[\p{L}\p{N}_]/u.test(afterCurrency)) return false;
  // Recognize conflicts beyond the four decodable currencies. Only exact codes
  // from the pinned ISO list count; uppercase words such as VAT/DUE do not.
  for (const match of facts.context.text.matchAll(
    /(?:^|[^\p{L}\p{N}_])([A-Z]{3})(?=$|[^\p{L}\p{N}_])/gu,
  ))
    if (isCurrentIsoCurrencyCode(match[1]!) && match[1] !== facts.currency) return false;
  const beforeAmount = text.slice(0, facts.amountLiteral.start).match(/.$/u)?.[0] ?? "",
    afterAmount = text.slice(facts.amountLiteral.end).match(/^./u)?.[0] ?? "";
  const amountExtension = /[\p{L}\p{N}_.,%٪％﹪‰‱+\-−＋－]/u;
  if (amountExtension.test(beforeAmount) || amountExtension.test(afterAmount)) return false;
  const beforeAmountTrimmed = text.slice(0, facts.amountLiteral.start).trimEnd().slice(-1),
    afterAmountTrimmed = text.slice(facts.amountLiteral.end).trimStart().slice(0, 1);
  if (/[\d+\-−]/u.test(beforeAmountTrimmed)) return false;
  if (beforeAmountTrimmed === "(" && afterAmountTrimmed === ")") return false;
  return true;
}

export type InvoiceEvidenceUnknownReason =
  | "missing_evidence"
  | "invalid_evidence"
  | "stale_evidence"
  | "incomplete_source"
  | "low_confidence";
export type InvoiceEvidenceReviewResult =
  | { state: "ready"; evidence: InvoiceEvidence }
  | {
      state: "unknown";
      reason: InvoiceEvidenceUnknownReason;
    };

/** Compatible literal evidence for provisional human review, never action authority.
 * The trusted caller computes the current source binding; literals use this exact input.
 * No comparison or forwarding rule is needed to reuse these facts in a reviewed form. */
export function invoiceEvidenceForReview(
  evidence: unknown,
  current: { binding: unknown; text: string; complete: boolean; truncated: boolean },
): InvoiceEvidenceReviewResult {
  if (current.complete !== true || current.truncated !== false || typeof current.text !== "string")
    return { state: "unknown", reason: "incomplete_source" };
  if (evidence === null || evidence === undefined)
    return { state: "unknown", reason: "missing_evidence" };
  const parsed = invoiceEvidenceSchema.safeParse(evidence);
  if (!parsed.success) return { state: "unknown", reason: "invalid_evidence" };
  if (!sameExtractionBinding(parsed.data.binding, current.binding))
    return { state: "unknown", reason: "stale_evidence" };
  const facts = parsed.data.facts;
  if (!validInvoiceFacts(facts, current.text))
    return { state: "unknown", reason: "invalid_evidence" };
  if (facts.confidence < INVOICE_REVIEW_MIN_CONFIDENCE || facts.pNull > INVOICE_REVIEW_MAX_P_NULL)
    return { state: "unknown", reason: "low_confidence" };
  return { state: "ready", evidence: parsed.data };
}

export type InvoiceConditionOutcome =
  | { outcome: "match" }
  | { outcome: "no_match" }
  | { outcome: "unknown"; reason: "invalid_condition" | InvoiceEvidenceUnknownReason };

/** A deterministic, provisional review hint. A match grants no automatic action authority.
 * Incomplete, stale and uncertain evidence stays unknown, including for neq. */
export function invoiceConditionOutcome(
  condition: unknown,
  evidence: unknown,
  current: { binding: unknown; text: string; complete: boolean; truncated: boolean },
): InvoiceConditionOutcome {
  const predicate = invoiceConditionSchema.safeParse(condition);
  if (!predicate.success) return { outcome: "unknown", reason: "invalid_condition" };
  const reviewed = invoiceEvidenceForReview(evidence, current);
  if (reviewed.state === "unknown") return { outcome: "unknown", reason: reviewed.reason };
  const facts = reviewed.evidence.facts;
  if (facts.currency !== predicate.data.currency) return { outcome: "no_match" };
  const amount = facts.amountMinor,
    threshold = predicate.data.amountMinor;
  let match: boolean;
  switch (predicate.data.comparison) {
    case "gt":
      match = amount > threshold;
      break;
    case "gte":
      match = amount >= threshold;
      break;
    case "lt":
      match = amount < threshold;
      break;
    case "lte":
      match = amount <= threshold;
      break;
    case "eq":
      match = amount === threshold;
      break;
    case "neq":
      match = amount !== threshold;
      break;
  }
  return { outcome: match ? "match" : "no_match" };
}
