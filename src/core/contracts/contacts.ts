import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

export const MAX_CONTACT_SUGGESTIONS = 8;
export const contactSchema = z.object({
  name: z.string().max(200),
  address: z.string().max(320),
});
export type Contact = z.infer<typeof contactSchema>;

/** People this workspace has corresponded with whose name or address contains `q`. */
export const listContacts = defineEndpoint({
  method: "GET",
  path: "/api/contacts",
  query: z.object({ q: z.string().trim().min(1).max(100) }),
  response: z.object({ contacts: z.array(contactSchema).max(MAX_CONTACT_SUGGESTIONS) }),
});
