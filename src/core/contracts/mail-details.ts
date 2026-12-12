import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { extractionLiteralSchema, mailExtractionBindingSchema } from "./mail-extraction.ts";
import { mailInvoiceFactsReasonSchema } from "./mail-invoice-facts.ts";

export const mailDetailsBindingSchema = mailExtractionBindingSchema.extend({
  schemaRevision: z.literal("mail-details-v1"),
  adapterRevision: z.literal("clairic-details-v1"),
});
export const detailNames = [
  "title",
  "projectReference",
  "dueDate",
  "startsAt",
  "endsAt",
  "timezone",
  "location",
] as const;
export const detailNameSchema = z.enum(detailNames);
export const mailDetailSchema = z.strictObject({
  value: z.string().min(1).max(500),
  literal: extractionLiteralSchema,
  confidence: z.number().min(0).max(1),
  pNull: z.number().min(0).max(1),
});
export const mailDetailsEvidenceSchema = z.strictObject({
  binding: mailDetailsBindingSchema,
  facts: z.strictObject({
    title: mailDetailSchema.nullable(),
    projectReference: mailDetailSchema.nullable(),
    dueDate: mailDetailSchema.nullable(),
    startsAt: mailDetailSchema.nullable(),
    endsAt: mailDetailSchema.nullable(),
    timezone: mailDetailSchema.nullable(),
    location: mailDetailSchema.nullable(),
  }),
});
export const mailDetailsConditionSchema = z
  .strictObject({
    project: z
      .strictObject({
        comparison: z.enum(["eq", "neq", "contains"]),
        value: z.string().trim().min(1).max(200),
      })
      .nullable(),
    dueDate: z
      .strictObject({ comparison: z.enum(["eq", "neq", "before", "after"]), value: z.iso.date() })
      .nullable(),
  })
  .refine(
    (value) => value.project !== null || value.dueDate !== null,
    "Choose a project or due date condition.",
  );
const id = z.string().min(1).max(64);
export const mailDetailsReceiptSchema = z.object({
  mailId: id,
  extractionId: id.nullable(),
  revision: z.number().int().min(0).nullable(),
  state: z.enum(["pending", "processing", "ready", "unknown"]),
  reason: mailInvoiceFactsReasonSchema.nullable(),
  evidence: mailDetailsEvidenceSchema.nullable(),
  nextAttemptAt: z.number().int().min(0).nullable(),
  reviewRequired: z.literal(true),
});
const params = z.object({ id });
export const requestMailDetails = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/details",
  params,
  maxRequestBytes: 1024,
  body: z.object({ extractionId: id.optional() }),
  response: z.object({ facts: mailDetailsReceiptSchema }),
});
export const getMailDetails = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/details",
  params,
  query: z.object({ extractionId: id.optional() }),
  response: z.object({ facts: mailDetailsReceiptSchema }),
});
export type MailDetailsEvidence = z.output<typeof mailDetailsEvidenceSchema>;
export type MailDetailsBinding = z.output<typeof mailDetailsBindingSchema>;
export type MailDetail = z.output<typeof mailDetailSchema>;
export type DetailName = z.output<typeof detailNameSchema>;
export type MailDetailsReceipt = z.output<typeof mailDetailsReceiptSchema>;
export type MailDetailsCondition = z.output<typeof mailDetailsConditionSchema>;
