import { z } from "zod";
export const sendAttemptState = z.enum([
  "sending",
  "unknown",
  "accepted",
  "not_accepted",
  "conflict",
]);
export const sendSnapshotSchema = z.object({
  from: z.string(),
  to: z.string(),
  cc: z.string(),
  bcc: z.string(),
  subject: z.string(),
  revision: z.number().int().min(0),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
  attachmentRevision: z.number().int().min(0),
});
export const sendAttemptSchema = z.object({
  id: z.uuid(),
  mailId: z.string().nullable(),
  mailboxId: z.string().nullable(),
  origin: z.enum(["live", "legacy", "restored"]),
  state: sendAttemptState,
  revision: z.number().int().min(0),
  leaseUntil: z.number().int(),
  createdAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  updatedAt: z.number().int(),
  initiatedBy: z.string().nullable(),
  reason: z.string().nullable(),
  providerMessageId: z.string().nullable(),
  rfcMessageId: z.string().nullable(),
  acceptanceSource: z.enum(["provider", "operator"]).nullable(),
  reviewOutcome: z.enum(["accepted", "not_accepted"]).nullable(),
  reviewedBy: z.string().nullable(),
  reviewedAt: z.number().int().nullable(),
  snapshot: sendSnapshotSchema,
  canReviewAccepted: z.boolean(),
  canReviewNotAccepted: z.boolean(),
});
export type SendSnapshot = z.infer<typeof sendSnapshotSchema>;
export type SendAttempt = z.infer<typeof sendAttemptSchema>;
