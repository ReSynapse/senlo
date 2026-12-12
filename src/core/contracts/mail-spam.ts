import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { mailSchema } from "./mail.ts";

/** Manual classification changes one retained copy. On mail whose sender
 * Cloudflare authenticated (DMARC pass), it also remembers the choice for that
 * exact sender in this workspace (`senderRule`). It never notifies a provider
 * or sends/replays any message. */
export const setMailSpam = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/spam",
  maxRequestBytes: 1024,
  params: z.object({ id: z.string().min(1).max(64) }),
  body: z.object({
    verdict: z.enum(["spam", "not_spam"]),
    revision: z.number().int().min(0),
  }),
  response: z.object({
    message: mailSchema,
    /** The remembered choice for this sender, or null when nothing was remembered. */
    senderRule: z.enum(["allow", "block"]).nullable().default(null),
  }),
});

/** Most blocked senders one workspace lists; older blocks still apply. */
export const BLOCKED_SENDERS_LIMIT = 500;
export const blockedSenderSchema = z.object({
  id: z.string(),
  /** The exact, lower-cased From address the block applies to. */
  sender: z.string(),
  /** Epoch ms of the latest Block or Mark as spam that set it. */
  updatedAt: z.number().int(),
});
export type BlockedSender = z.infer<typeof blockedSenderSchema>;
/** Verified senders this workspace blocked, newest first. */
export const listBlockedSenders = defineEndpoint({
  method: "GET",
  path: "/api/mail-sender-blocks",
  response: z.object({ senders: z.array(blockedSenderSchema).max(BLOCKED_SENDERS_LIMIT) }),
});
/** Forgets the block; the sender's later mail is checked as usual again. */
export const unblockSender = defineEndpoint({
  method: "DELETE",
  path: "/api/mail-sender-blocks/:id",
  params: z.object({ id: z.string().min(1).max(64) }),
  response: z.object({ removed: z.literal(true) }),
});
