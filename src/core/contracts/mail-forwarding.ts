import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { invoiceConditionSchema } from "./mail-extraction.ts";
import { mailDetailsConditionSchema } from "./mail-details.ts";

export const MAX_FORWARD_DESTINATIONS = 20;
export const MAX_FORWARD_RULES = 100;
/** Provisional, unevaluated Clef confidence (percent) required before a category condition forwards. */
export const FORWARD_CATEGORY_MIN_CONFIDENCE = 80;
const id = z.string().min(1).max(64),
  revision = z.number().int().min(0);
export const forwardConditionsSchema = z.object({
  fromContains: z.string().trim().max(320).default(""),
  toContains: z.string().trim().max(320).default(""),
  subjectContains: z.string().trim().max(500).default(""),
  bodyContains: z.string().trim().max(1000).default(""),
  details: mailDetailsConditionSchema.nullable().optional(),
});
export type ForwardConditions = z.output<typeof forwardConditionsSchema>;
export const forwardDestinationInput = z.object({
  id: z.uuid(),
  address: z
    .email()
    .max(320)
    .transform((value) => value.toLowerCase()),
});
export const forwardDestinationSchema = z.object({
  id,
  address: z.email(),
  state: z.enum(["pending", "verified", "disabled"]),
  revision,
  expiresAt: z.number().int(),
  sentAt: z.number().int(),
  verifiedAt: z.number().int().nullable(),
  createdAt: z.number().int(),
  verificationError: z.enum(["delivery_failed"]).nullable(),
});
export const forwardRuleCategory = id.nullable();
export const forwardRuleInput = z.object({
  id: z.uuid(),
  mailboxId: id,
  destinationId: id,
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  conditions: forwardConditionsSchema,
  /** Optional Clef category the message must be classified into before forwarding. */
  categoryId: forwardRuleCategory.default(null),
  invoiceCondition: invoiceConditionSchema.nullable().default(null),
});
/** An omitted category keeps the saved one, so older clients cannot widen a category rule. */
export const forwardRuleEditInput = forwardRuleInput.omit({ id: true }).extend({
  revision,
  categoryId: forwardRuleCategory.optional(),
  invoiceCondition: invoiceConditionSchema.nullable().optional(),
});
export const forwardRuleSchema = forwardRuleInput.extend({
  id,
  revision,
  createdAt: z.number().int(),
});
export const forwardDeliveryState = z.enum([
  "classifying",
  "held",
  "pending",
  "processing",
  "retry",
  "sent",
  "failed",
  "unknown",
  "cancelled",
  "suppressed",
]);
export const forwardDeliverySchema = z.object({
  id,
  mailId: id.nullable(),
  mailboxId: id.nullable(),
  destinationId: id.nullable(),
  destinationRevision: revision,
  addressSnapshot: z.email(),
  envelopeFrom: z.string(),
  matchingRules: z.array(
    z.object({
      id,
      revision,
      extractionId: id.optional(),
      extractionRevision: revision.optional(),
      detailsExtractionId: id.optional(),
      detailsExtractionRevision: revision.optional(),
    }),
  ),
  state: forwardDeliveryState,
  phase: z.enum(["idle", "preparing", "sending"]),
  revision,
  attempts: z.number().int().min(0),
  nextAttemptAt: z.number().int(),
  leaseUntil: z.number().int(),
  providerMessageId: z.string().nullable(),
  reason: z.string().nullable(),
  spamBlocked: z.boolean().default(false),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
const params = z.object({ id }),
  version = z.object({ revision });
export const listForwardDestinations = defineEndpoint({
  method: "GET",
  path: "/api/mail-forwarding/destinations",
  query: z.object({ cursor: id.optional() }),
  response: z.object({
    destinations: z.array(forwardDestinationSchema),
    nextCursor: id.nullable(),
  }),
});
export const getForwardDestination = defineEndpoint({
  method: "GET",
  path: "/api/mail-forwarding/destinations/:id",
  params,
  response: z.object({ destination: forwardDestinationSchema }),
});
export const createForwardDestination = defineEndpoint({
  method: "POST",
  path: "/api/mail-forwarding/destinations",
  maxRequestBytes: 4096,
  body: forwardDestinationInput,
  response: z.object({ destination: forwardDestinationSchema }),
});
export const resendForwardDestination = defineEndpoint({
  method: "POST",
  path: "/api/mail-forwarding/destinations/:id/resend",
  maxRequestBytes: 1024,
  params,
  body: version,
  response: z.object({ destination: forwardDestinationSchema }),
});
export const disableForwardDestination = defineEndpoint({
  method: "POST",
  path: "/api/mail-forwarding/destinations/:id/disable",
  maxRequestBytes: 1024,
  params,
  body: version,
  response: z.object({ destination: forwardDestinationSchema }),
});
export const confirmForwardDestination = defineEndpoint({
  method: "POST",
  path: "/api/mail-forwarding/confirm",
  maxRequestBytes: 2048,
  body: z.object({ token: z.string().regex(/^[a-f0-9]{64}$/) }),
  response: z.object({ confirmed: z.literal(true) }),
});
export const listForwardRules = defineEndpoint({
  method: "GET",
  path: "/api/mail-forwarding/rules",
  query: z.object({ cursor: id.optional(), mailboxId: id.optional() }),
  response: z.object({ rules: z.array(forwardRuleSchema), nextCursor: id.nullable() }),
});
export const getForwardRule = defineEndpoint({
  method: "GET",
  path: "/api/mail-forwarding/rules/:id",
  params,
  response: z.object({ rule: forwardRuleSchema }),
});
export const createForwardRule = defineEndpoint({
  method: "POST",
  path: "/api/mail-forwarding/rules",
  maxRequestBytes: 16 * 1024,
  body: forwardRuleInput,
  response: z.object({ rule: forwardRuleSchema }),
});
export const updateForwardRule = defineEndpoint({
  method: "PUT",
  path: "/api/mail-forwarding/rules/:id",
  maxRequestBytes: 16 * 1024,
  params,
  body: forwardRuleEditInput,
  response: z.object({ rule: forwardRuleSchema }),
});
export const removeForwardRule = defineEndpoint({
  method: "POST",
  path: "/api/mail-forwarding/rules/:id/remove",
  maxRequestBytes: 1024,
  params,
  body: version,
  response: z.object({ removed: z.literal(true) }),
});
export const listForwardDeliveries = defineEndpoint({
  method: "GET",
  path: "/api/mail-forwarding/deliveries",
  query: z.object({ cursor: id.optional(), mailboxId: id.optional() }),
  response: z.object({ deliveries: z.array(forwardDeliverySchema), nextCursor: id.nullable() }),
});
export const retryForwardDelivery = defineEndpoint({
  method: "POST",
  path: "/api/mail-forwarding/deliveries/:id/retry",
  maxRequestBytes: 1024,
  params,
  body: version,
  response: z.object({ delivery: forwardDeliverySchema }),
});
export const resolveForwardDelivery = defineEndpoint({
  method: "POST",
  path: "/api/mail-forwarding/deliveries/:id/resolve",
  maxRequestBytes: 1024,
  params,
  body: version.extend({ outcome: z.enum(["sent", "not_sent"]) }),
  response: z.object({ delivery: forwardDeliverySchema }),
});
export const reviewForwardDelivery = defineEndpoint({
  method: "POST",
  path: "/api/mail-forwarding/deliveries/:id/review",
  maxRequestBytes: 1024,
  params,
  body: version.extend({ decision: z.enum(["release", "discard"]) }),
  response: z.object({ delivery: forwardDeliverySchema }),
});
export type ForwardDestination = z.output<typeof forwardDestinationSchema>;
export type ForwardRule = z.output<typeof forwardRuleSchema>;
export type ForwardDelivery = z.output<typeof forwardDeliverySchema>;
