import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { mailboxSchema } from "./mail.ts";

const params = z.object({ id: z.string().min(1).max(64) });
export const routingInput = z.object({
  revision: z.number().int().min(0),
  catchAllMailboxId: z.string().min(1).max(64).nullable(),
});
export const routingSchema = routingInput.extend({
  canRoute: z.boolean(),
  mailboxes: z.array(mailboxSchema),
});
export const getMailRouting = defineEndpoint({
  method: "GET",
  path: "/api/domains/:id/routing",
  params,
  response: z.object({ routing: routingSchema }),
});
export const updateMailRouting = defineEndpoint({
  method: "PUT",
  path: "/api/domains/:id/routing",
  params,
  body: routingInput,
  response: z.object({ routing: routingSchema }),
});
export type MailRouting = z.infer<typeof routingSchema>;
