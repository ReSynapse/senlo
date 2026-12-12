import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { mailSchema } from "./mail.ts";

export const conversationSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  linked: z.boolean(),
  participants: z.array(z.string()).max(51),
  parentMailId: z.string().nullable(),
});
export type Conversation = z.output<typeof conversationSchema>;

export const describeMailConversations = defineEndpoint({
  method: "POST",
  path: "/api/mail/conversation-descriptors",
  body: z.object({ ids: z.array(z.string().min(1).max(64)).min(1).max(50) }),
  response: z.object({
    conversations: z.array(z.object({ mailId: z.string(), conversation: conversationSchema })),
  }),
});

export const getMailConversation = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/conversation",
  params: z.object({ id: z.string().min(1).max(64) }),
  query: z.object({ cursor: z.string().min(1).max(64).optional() }),
  response: z.object({
    conversation: conversationSchema,
    messages: z.array(mailSchema).max(25),
    nextCursor: z.string().nullable(),
  }),
});
