import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import {
  mailDetailSchema,
  mailDetailsBindingSchema,
  mailDetailsEvidenceSchema,
  mailDetailsReceiptSchema,
} from "./mail-details.ts";

export const nextStepIntentNames = ["taskIntent", "eventIntent", "primaryIntent"] as const;
export const nextStepTitleNames = ["taskTitle", "eventTitle"] as const;
export const mailNextStepsBindingSchema = mailDetailsBindingSchema.extend({
  schemaRevision: z.literal("mail-next-steps-v1"),
  adapterRevision: z.literal("clairic-next-steps-v1"),
});
export const mailNextStepsEvidenceSchema = z.strictObject({
  binding: mailNextStepsBindingSchema,
  facts: mailDetailsEvidenceSchema.shape.facts.extend({
    taskTitle: mailDetailSchema.nullable(),
    eventTitle: mailDetailSchema.nullable(),
  }),
  intents: z.strictObject({
    taskIntent: mailDetailSchema.nullable(),
    eventIntent: mailDetailSchema.nullable(),
    primaryIntent: mailDetailSchema.nullable(),
  }),
});
export const mailNextStepsReceiptSchema = mailDetailsReceiptSchema.extend({
  evidence: mailNextStepsEvidenceSchema.nullable(),
});
const id = z.string().min(1).max(64);
export const getMailNextSteps = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/next-steps",
  params: z.object({ id }),
  query: z.object({ extractionId: id.optional() }),
  response: z.object({ facts: mailNextStepsReceiptSchema }),
});
export const requestMailNextSteps = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/next-steps",
  params: z.object({ id }),
  maxRequestBytes: 1024,
  body: z.object({ extractionId: id.optional() }),
  response: z.object({ facts: mailNextStepsReceiptSchema }),
});
export type MailNextStepsBinding = z.output<typeof mailNextStepsBindingSchema>;
export type MailNextStepsEvidence = z.output<typeof mailNextStepsEvidenceSchema>;
export type MailNextStepsReceipt = z.output<typeof mailNextStepsReceiptSchema>;
