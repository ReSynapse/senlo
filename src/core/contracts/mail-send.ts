import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { mailSchema } from "./mail.ts";
import { sendAttemptSchema } from "./mail-send-types.ts";
export { sendAttemptSchema, sendAttemptState, sendSnapshotSchema } from "./mail-send-types.ts";
export type { SendAttempt, SendSnapshot } from "./mail-send-types.ts";
const params = z.object({ id: z.string().min(1).max(64) });
const receipt = z.object({ attempt: sendAttemptSchema, message: mailSchema.nullable() });
export const getSendAttempt = defineEndpoint({
  method: "GET",
  path: "/api/mail-send-attempts/:id",
  params,
  response: receipt,
});
export const listSendAttempts = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/send-attempts",
  params,
  query: z.object({ cursor: z.uuid().optional() }),
  response: z.object({
    attempts: z.array(sendAttemptSchema).max(50),
    nextCursor: z.string().nullable(),
  }),
});
export const reviewSendAttempt = defineEndpoint({
  method: "POST",
  path: "/api/mail-send-attempts/:id/review",
  params,
  body: z.object({
    revision: z.number().int().min(0),
    outcome: z.enum(["accepted", "not_accepted"]),
  }),
  response: receipt,
});
export const adoptUnknownSendAttempt = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/send-attempts/adopt",
  params,
  body: z.object({ intentId: z.uuid() }),
  response: receipt,
});
