import { z } from "zod";
import {
  detailNames,
  mailDetailsConditionSchema,
  mailDetailsEvidenceSchema,
  type DetailName,
  type MailDetail,
  type MailDetailsEvidence,
} from "./contracts/mail-details.ts";
import {
  INVOICE_REVIEW_MAX_P_NULL,
  INVOICE_REVIEW_MIN_CONFIDENCE,
} from "./contracts/mail-extraction.ts";
import { validExtractionLiteral } from "./mail-extraction.ts";

export function validDetailValue(name: DetailName, value: string) {
  if (name === "dueDate") return z.iso.date().safeParse(value).success;
  if (name === "startsAt" || name === "endsAt")
    return z.iso.datetime({ offset: true }).safeParse(value).success;
  if (name === "timezone") {
    if (!/^(?:UTC|[A-Za-z][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9._+-]+)+)$/.test(value)) return false;
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }
  return (
    value.trim().length > 0 &&
    value.length <= (name === "title" || name === "projectReference" ? 200 : 500)
  );
}
export function validMailDetails(evidence: unknown, text: string): evidence is MailDetailsEvidence {
  const parsed = mailDetailsEvidenceSchema.safeParse(evidence);
  return (
    parsed.success &&
    detailNames.every((name) => {
      const field = parsed.data.facts[name];
      return (
        field === null ||
        (validDetailValue(name, field.value) &&
          validExtractionLiteral(field.literal, text) &&
          (name === "dueDate" ||
            name === "startsAt" ||
            name === "endsAt" ||
            field.value === field.literal.text))
      );
    })
  );
}
export function usableDetail(field: MailDetail | null | undefined): field is MailDetail {
  return (
    !!field &&
    field.confidence >= INVOICE_REVIEW_MIN_CONFIDENCE &&
    field.pNull <= INVOICE_REVIEW_MAX_P_NULL
  );
}
export function sameDetailsBinding(
  left: Readonly<Record<string, string | null>>,
  right: Readonly<Record<string, string | null>>,
) {
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(([key, value]) => right[key] === value)
  );
}
export function detailsConditionOutcome(
  condition: unknown,
  evidence: unknown,
  current: { binding: MailDetailsEvidence["binding"]; text: string },
) {
  if (
    !validMailDetails(evidence, current.text) ||
    !sameDetailsBinding(evidence.binding, current.binding)
  )
    return { outcome: "unknown" as const, reason: "invalid_evidence" };
  return compareDetailsCondition(condition, evidence);
}
/** Use only after the receipt/source evidence has been validated. This grants no action authority. */
export function compareDetailsCondition(condition: unknown, evidence: MailDetailsEvidence) {
  const parsed = mailDetailsConditionSchema.safeParse(condition);
  if (!parsed.success) return { outcome: "unknown" as const, reason: "invalid_condition" };
  const outcomes: boolean[] = [];
  for (const [predicate, field] of [
    [parsed.data.project, evidence.facts.projectReference],
    [parsed.data.dueDate, evidence.facts.dueDate],
  ] as const) {
    if (!predicate) continue;
    if (!usableDetail(field)) return { outcome: "unknown" as const, reason: "missing_value" };
    const left = field.value,
      right = predicate.value;
    outcomes.push(
      predicate.comparison === "eq"
        ? left === right
        : predicate.comparison === "neq"
          ? left !== right
          : predicate.comparison === "contains"
            ? left.includes(right)
            : predicate.comparison === "before"
              ? left < right
              : left > right,
    );
  }
  return { outcome: outcomes.every(Boolean) ? ("match" as const) : ("no_match" as const) };
}
