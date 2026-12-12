import {
  hasFilterAction,
  hasFilterCondition,
  type AutomationCall,
  type MailFilter,
  type MailFilterActions,
  type MailFilterConditions,
} from "./contracts/mail-filters.ts";
import { endpointHost } from "./automation-endpoint.ts";
import { matchesForwardConditions } from "./mail-forwarding.ts";

/** What a filter reads from one incoming message. */
export interface MailFilterFields {
  /** The From address. */
  from: string;
  fromName: string;
  /** The delivered-to address plus every To and Cc header address. */
  recipients: readonly string[];
  subject: string;
  text: string;
  hasAttachment: boolean;
}

/** `is` compares the whole address, or the whole domain when the value names
 * only a domain (`example.com` or `@example.com`). Subdomains do not match. */
function fromIs(value: string, address: string) {
  const wanted = value.trim().toLowerCase(),
    actual = address.trim().toLowerCase(),
    at = wanted.lastIndexOf("@");
  if (at > 0) return actual === wanted;
  return actual.slice(actual.lastIndexOf("@") + 1) === wanted.slice(at + 1);
}

/** Every nonempty condition must match; a filter without conditions matches nothing.
 * Text conditions share the forwarding matcher: literal, case-insensitive substrings. */
export function matchesMailFilter(conditions: MailFilterConditions, fields: MailFilterFields) {
  if (!hasFilterCondition(conditions)) return false;
  if (conditions.hasAttachment && !fields.hasAttachment) return false;
  const exact = conditions.fromMatch === "is" && conditions.from.trim() !== "";
  if (exact && !fromIs(conditions.from, fields.from)) return false;
  return matchesForwardConditions(
    {
      fromContains: exact ? "" : conditions.from,
      toContains: conditions.recipientContains,
      subjectContains: conditions.subjectContains,
      bodyContains: conditions.bodyContains,
    },
    {
      from: `${fields.fromName} ${fields.from}`,
      to: fields.recipients.join(" "),
      subject: fields.subject,
      text: fields.text,
    },
  );
}

type PlannedFilter = Pick<MailFilter, "id" | "revision" | "enabled" | "conditions" | "actions">;
export interface MailFilterPlan extends Omit<MailFilterActions, "endpointUrl"> {
  /** The first matching filter; the message records it. */
  filterId: string;
  /** Every filter that contributed, so the write can require them unchanged. */
  filters: { id: string; revision: number }[];
  /** Matching automations that call an endpoint: each queues one call. */
  endpoints: { id: string; revision: number; url: string }[];
}

/**
 * Combines every matching enabled filter, in the saved order: the first
 * category wins, the other actions add up, and each endpoint gets its own
 * call. Null when nothing matches or the matching filters have no action left.
 */
export function mailFilterPlan(
  filters: readonly PlannedFilter[],
  fields: MailFilterFields,
): MailFilterPlan | null {
  const matched = filters.filter(
    (filter) =>
      filter.enabled &&
      hasFilterAction(filter.actions) &&
      matchesMailFilter(filter.conditions, fields),
  );
  const [first] = matched;
  if (!first) return null;
  return {
    filterId: first.id,
    filters: matched.map(({ id, revision }) => ({ id, revision })),
    categoryId: matched.find((filter) => filter.actions.categoryId)?.actions.categoryId ?? null,
    star: matched.some((filter) => filter.actions.star),
    markRead: matched.some((filter) => filter.actions.markRead),
    trash: matched.some((filter) => filter.actions.trash),
    endpoints: matched.flatMap(({ id, revision, actions }) =>
      actions.endpointUrl ? [{ id, revision, url: actions.endpointUrl }] : [],
    ),
  };
}

/** "From contains news@ · Subject contains digest" for a filter row. */
export function describeFilterConditions(conditions: MailFilterConditions) {
  return [
    conditions.from &&
      `From ${conditions.fromMatch === "is" ? "is" : "contains"} ${conditions.from}`,
    conditions.recipientContains && `To contains ${conditions.recipientContains}`,
    conditions.subjectContains && `Subject contains ${conditions.subjectContains}`,
    conditions.bodyContains && `Body contains ${conditions.bodyContains}`,
    conditions.hasAttachment && "Has an attachment",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** "File under Updates · Star" for an automation row; "" when no action is left. */
export function describeFilterActions(
  actions: MailFilterActions,
  categoryName: (id: string) => string | undefined,
) {
  return [
    actions.categoryId && `File under ${categoryName(actions.categoryId) ?? "a category"}`,
    actions.trash && "Move to Trash",
    actions.star && "Star",
    actions.markRead && "Mark as read",
    actions.endpointUrl && `Call ${endpointHost(actions.endpointUrl) || "an endpoint"}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

const CALL_PROBLEMS: Record<NonNullable<AutomationCall["error"]>, string> = {
  timeout: "it took longer than 10 seconds",
  network: "the endpoint couldn’t be reached",
  redirect: "it answered with a redirect, which isn’t followed",
  status: "it answered with an error",
  unsafe_address: "that address can’t be called",
  secret_unavailable: "the signing secret couldn’t be read",
  automation_changed: "the automation changed first",
  message_gone: "the message was deleted or marked as spam",
  restored: "the service was restored from a backup before it went out",
};

/** One calm line about an endpoint call, e.g. "Delivered" or
 * "Failed (HTTP 404): it answered with an error". */
export function describeAutomationCall(call: AutomationCall) {
  const status = call.responseStatus ? ` (HTTP ${call.responseStatus})` : "";
  const problem = call.error ? CALL_PROBLEMS[call.error] : "";
  switch (call.state) {
    case "delivered":
      return "Delivered";
    case "sending":
      return "Calling now";
    case "pending":
      return call.attempts === 0
        ? "Waiting to call"
        : `Not delivered yet${status}: ${problem}. Trying again soon.`;
    case "failed":
      return `Failed${status}: ${problem}`;
    case "cancelled":
      return `Skipped: ${problem}`;
  }
}
