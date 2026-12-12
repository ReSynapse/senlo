import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { endpointUrlProblem, MAX_ENDPOINT_URL_LENGTH } from "../automation-endpoint.ts";

/** Automations ("filters" in code and the API, ADR 0233 and 0251) one
 * workspace may keep; arrival reads them all in one query. */
export const MAX_MAIL_FILTERS = 50;
const id = z.string().min(1).max(64),
  revision = z.number().int().min(0);

/** Every nonempty condition must match. Text is literal and case-insensitive. */
export const mailFilterConditionsSchema = z.object({
  /** The sender. `contains` also reads the display name; `is` needs the exact
   * address, or the exact domain when the value has no local part. */
  from: z.string().trim().max(320).default(""),
  fromMatch: z.enum(["contains", "is"]).default("contains"),
  /** Any To or Cc address, or the address the message was delivered to. */
  recipientContains: z.string().trim().max(320).default(""),
  subjectContains: z.string().trim().max(500).default(""),
  bodyContains: z.string().trim().max(1000).default(""),
  /** True matches only mail with at least one attached file. */
  hasAttachment: z.boolean().default(false),
});
export type MailFilterConditions = z.output<typeof mailFilterConditionsSchema>;

/** Call an endpoint: POST signed JSON about the message to this HTTPS address. */
const endpointUrl = z
  .string()
  .trim()
  .max(MAX_ENDPOINT_URL_LENGTH)
  .nullable()
  .transform((value) => value || null);

/** Archive is no longer an action (ADR 0251): an older client's `archive` key is dropped. */
export const mailFilterActionsSchema = z.object({
  categoryId: id.nullable().default(null),
  star: z.boolean().default(false),
  markRead: z.boolean().default(false),
  trash: z.boolean().default(false),
  endpointUrl: endpointUrl.default(null),
});
export type MailFilterActions = z.output<typeof mailFilterActionsSchema>;
/** An edit leaves out `endpointUrl` when its client predates endpoints: absent
 * keeps the saved address and secret, null removes them. */
const mailFilterEditActionsSchema = mailFilterActionsSchema.extend({
  endpointUrl: endpointUrl.optional(),
});
type CheckedActions = Omit<MailFilterActions, "endpointUrl"> & { endpointUrl?: string | null };

export function hasFilterCondition(conditions: MailFilterConditions) {
  return Boolean(
    conditions.from ||
    conditions.recipientContains ||
    conditions.subjectContains ||
    conditions.bodyContains ||
    conditions.hasAttachment,
  );
}
export function hasFilterAction(actions: CheckedActions) {
  return Boolean(
    actions.categoryId || actions.star || actions.markRead || actions.trash || actions.endpointUrl,
  );
}

const fields = {
  /** Null applies the filter to every mailbox of the workspace. */
  mailboxId: id.nullable().default(null),
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  conditions: mailFilterConditionsSchema,
  actions: mailFilterActionsSchema,
};
type Checked = { conditions: MailFilterConditions; actions: CheckedActions };
/** A filter needs something to match and something to do; a rule that matched
 * all mail, or sent it to both Archive and Trash, is refused. */
function check(value: Checked, ctx: z.core.$RefinementCtx<Checked>) {
  if (!hasFilterCondition(value.conditions))
    ctx.addIssue({
      code: "custom",
      path: ["conditions"],
      message: "Add at least one condition.",
    });
  // An edit without `endpointUrl` may keep a saved endpoint; the server checks it.
  if (!hasFilterAction(value.actions) && value.actions.endpointUrl !== undefined)
    ctx.addIssue({ code: "custom", path: ["actions"], message: "Choose at least one action." });
  const problem = value.actions.endpointUrl ? endpointUrlProblem(value.actions.endpointUrl) : null;
  if (problem) ctx.addIssue({ code: "custom", path: ["actions", "endpointUrl"], message: problem });
}
export const mailFilterInput = z.object({ id: z.uuid(), ...fields }).superRefine(check);
export const mailFilterEditInput = z
  .object({ revision, ...fields, actions: mailFilterEditActionsSchema })
  .superRefine(check);
/** One endpoint call: its delivery ID and how it went. No message content. */
export const automationCallSchema = z.object({
  id,
  mailId: id,
  state: z.enum(["pending", "sending", "delivered", "failed", "cancelled"]),
  attempts: z.number().int().min(0),
  /** The HTTP status of the last answer, when there was one. */
  responseStatus: z.number().int().nullable(),
  /** Why the last attempt did not deliver. */
  error: z
    .enum([
      "timeout",
      "network",
      "redirect",
      "status",
      "unsafe_address",
      "secret_unavailable",
      "automation_changed",
      "message_gone",
      "restored",
    ])
    .nullable(),
  nextAttemptAt: z.number().int(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type AutomationCall = z.output<typeof automationCallSchema>;

/** A saved filter. Its category action reads null once that category is
 * deleted, so a filter can be left with nothing to do until it is edited.
 * Members who cannot manage automations see only the endpoint's origin. */
export const mailFilterSchema = z.object({
  id,
  revision,
  position: z.number().int(),
  createdAt: z.number().int(),
  ...fields,
  /** The newest endpoint calls, newest first (at most five). */
  calls: z.array(automationCallSchema).default([]),
});
export type MailFilter = z.output<typeof mailFilterSchema>;
export type MailFilterInput = z.output<typeof mailFilterInput>;

const params = z.object({ id });
/** Every member sees the filters that file their mail; owners and admins change them. */
export const listMailFilters = defineEndpoint({
  method: "GET",
  path: "/api/mail-filters",
  response: z.object({ filters: z.array(mailFilterSchema), canManage: z.boolean() }),
});
/** The signing secret, returned only by the write that created it. */
const secretShown = z.string().regex(/^whsec_[a-f0-9]{64}$/);
const saved = z.object({ filter: mailFilterSchema, endpointSecret: secretShown.optional() });
export const createMailFilter = defineEndpoint({
  method: "POST",
  path: "/api/mail-filters",
  maxRequestBytes: 12288,
  body: mailFilterInput,
  response: saved,
});
export const updateMailFilter = defineEndpoint({
  method: "PUT",
  path: "/api/mail-filters/:id",
  maxRequestBytes: 12288,
  params,
  body: mailFilterEditInput,
  response: saved,
});
/** Replaces the signing secret; the old one stops verifying at once. */
export const rotateEndpointSecret = defineEndpoint({
  method: "POST",
  path: "/api/mail-filters/:id/endpoint-secret",
  maxRequestBytes: 1024,
  params,
  body: z.object({ revision }),
  response: z.object({ filter: mailFilterSchema, endpointSecret: secretShown }),
});
/** Tries a failed call again, from its first attempt. */
export const retryAutomationCall = defineEndpoint({
  method: "POST",
  path: "/api/mail-filters/calls/:id/retry",
  maxRequestBytes: 1024,
  params,
  response: z.object({ call: automationCallSchema }),
});
export const removeMailFilter = defineEndpoint({
  method: "POST",
  path: "/api/mail-filters/:id/remove",
  maxRequestBytes: 1024,
  params,
  body: z.object({ revision }),
  response: z.object({ removed: z.literal(true) }),
});
/** The complete new order. A list that is not exactly the saved set is refused. */
export const reorderMailFilters = defineEndpoint({
  method: "POST",
  path: "/api/mail-filters/order",
  maxRequestBytes: 4096,
  body: z.object({ ids: z.array(id).min(1).max(MAX_MAIL_FILTERS) }),
  response: z.object({ filters: z.array(mailFilterSchema) }),
});
