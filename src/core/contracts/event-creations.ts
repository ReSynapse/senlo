import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { eventInput, eventSchema } from "./mail.ts";

/** Normalized, immutable input for one human local-calendar creation. */
export const eventCreationInput = eventInput.safeExtend({
  sourceMailId: z.string().min(1).max(64).nullable().default(null),
});
const receiptFields = {
  id: z.uuid(),
  input: eventCreationInput,
  createdAt: z.number().int().nonnegative(),
};
export const eventCreationSchema = z.discriminatedUnion("state", [
  z.object({ ...receiptFields, state: z.literal("created"), eventId: z.uuid() }),
  z.object({ ...receiptFields, state: z.literal("cancelled"), eventId: z.null() }),
]);
export const eventCreationResult = z.object({
  creation: eventCreationSchema,
  // The immutable receipt survives event deletion. An edited event is current,
  // while creation.input always describes the original accepted choices.
  event: eventSchema.nullable(),
});
const params = z.object({ id: z.uuid() });
export const getEventCreation = defineEndpoint({
  method: "GET",
  path: "/api/event-creations/:id",
  params,
  response: eventCreationResult,
});
export const putEventCreation = defineEndpoint({
  method: "PUT",
  path: "/api/event-creations/:id",
  params,
  body: eventCreationInput,
  response: eventCreationResult,
});
export const cancelEventCreation = defineEndpoint({
  method: "POST",
  path: "/api/event-creations/:id/cancel",
  params,
  body: eventCreationInput,
  response: eventCreationResult,
});
export type EventCreation = z.output<typeof eventCreationSchema>;
export type EventCreationResult = z.output<typeof eventCreationResult>;
