import {
  FORWARD_CATEGORY_MIN_CONFIDENCE,
  type ForwardConditions,
  type ForwardDelivery,
} from "./contracts/mail-forwarding.ts";

export interface ForwardMatchFields {
  from: string;
  to: string;
  subject: string;
  text: string;
}
/** Every nonempty condition must match; empty conditions mean future incoming mail. */
export function matchesForwardConditions(
  conditions: ForwardConditions,
  fields: ForwardMatchFields,
) {
  return (
    [
      [conditions.fromContains, fields.from],
      [conditions.toContains, fields.to],
      [conditions.subjectContains, fields.subject],
      [conditions.bodyContains, fields.text],
    ] as const
  ).every(
    ([needle, haystack]) =>
      !needle.trim() || haystack.toLowerCase().includes(needle.trim().toLowerCase()),
  );
}
export interface ForwardClassification {
  categoryId: string | null;
  /** Clef probability for its winning choice, as a percentage. */
  confidence: number | null;
  /** Null when no Clef answer exists or a person/agent assigned the category. */
  classificationModel: string | null;
}
export type CategoryForwardOutcome =
  | { outcome: "match" }
  | { outcome: "no_match" }
  | {
      outcome: "unknown";
      reason: "classification_pending" | "classification_changed" | "low_confidence";
    };
/** A category condition matches only a confident Clef answer for that exact category.
 * Missing or manual classification stays unknown; it never satisfies the condition. */
export function categoryForwardOutcome(
  categoryId: string | null,
  message: ForwardClassification,
): CategoryForwardOutcome {
  if (categoryId === null) return { outcome: "match" };
  if (message.classificationModel === null)
    return {
      outcome: "unknown",
      reason: message.categoryId === null ? "classification_pending" : "classification_changed",
    };
  if (message.categoryId !== categoryId) return { outcome: "no_match" };
  return typeof message.confidence === "number" &&
    message.confidence >= FORWARD_CATEGORY_MIN_CONFIDENCE
    ? { outcome: "match" }
    : { outcome: "unknown", reason: "low_confidence" };
}
const retryReasons = new Set([
  "storage_unavailable",
  "source_unavailable",
  "transport_unconfigured",
  "provider_rate_limit",
  "provider_daily_limit",
  "provider_sender_unverified",
  "provider_recipient_blocked",
]);
export function canRetryForwardDelivery(
  row: Pick<ForwardDelivery, "state" | "attempts" | "reason"> &
    Partial<Pick<ForwardDelivery, "spamBlocked">>,
) {
  return (
    row.state === "failed" &&
    !row.spamBlocked &&
    row.attempts < 5 &&
    row.reason !== null &&
    retryReasons.has(row.reason)
  );
}
export function canReviewForwardDelivery(
  row: Pick<ForwardDelivery, "state"> & Partial<Pick<ForwardDelivery, "spamBlocked">>,
) {
  return row.state === "held" && !row.spamBlocked;
}
export function canResolveForwardDelivery(row: Pick<ForwardDelivery, "state">) {
  return row.state === "unknown";
}
