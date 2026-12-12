import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

/** Reserved-domain fixture; never touches DNS or external mail. */
export const createRoutingPreview = defineEndpoint({
  method: "POST",
  path: "/api/dev/mail-routing",
  body: z.object({}),
  response: z.object({
    domainId: z.string(),
    name: z.string(),
    mailboxId: z.string(),
    fixture: z.literal(true),
  }),
});

/** Development only: mail captured by the dev mailbox instead of being sent. */
export const listDevMailbox = defineEndpoint({
  method: "GET",
  path: "/api/dev/mailbox",
  query: z.object({ to: z.string().optional() }),
  response: z.object({
    messages: z.array(
      z.object({
        id: z.number(),
        to: z.string(),
        from: z.string().nullable().optional(),
        toRecipients: z.array(z.string()).optional(),
        cc: z.array(z.string()).optional(),
        bcc: z.array(z.string()).optional(),
        headers: z.record(z.string(), z.string()).optional(),
        replyTo: z.string().nullable().optional(),
        subject: z.string(),
        text: z.string(),
        html: z.string(),
        template: z.string(),
        createdAt: z.iso.datetime(),
        attachments: z
          .array(
            z.object({
              filename: z.string(),
              type: z.string(),
              size: z.number().int(),
              sha256: z.string(),
            }),
          )
          .default([]),
      }),
    ),
  }),
});

/** Development only: runs the minute reminder sweep now, which local `cf dev` has no cron for. */
export const runDueReminders = defineEndpoint({
  method: "POST",
  path: "/api/dev/calendar-reminders",
  body: z.object({}),
  response: z.object({
    claimed: z.number().int(),
    sent: z.number().int(),
    missed: z.number().int(),
    capped: z.number().int(),
    failed: z.number().int(),
  }),
});

/** Development only: a fixed synthetic invitation (or its cancellation) from an
 * outside organizer to one of the caller's mailboxes, through the inbound path.
 * A mailbox that cannot receive locally gets a routed fixture mailbox instead. */
export const createInvitationPreview = defineEndpoint({
  method: "POST",
  path: "/api/dev/calendar-invitation",
  maxRequestBytes: 1024,
  body: z.object({
    mailboxId: z.string().min(1).max(64),
    method: z.enum(["request", "cancel"]),
  }),
  response: z.object({
    fixture: z.literal(true),
    mailId: z.string(),
    /** The invited mailbox: the given one, or a fixture mailbox on a routed reserved domain. */
    mailboxId: z.string(),
    address: z.string(),
    /** When the event starts: tomorrow 10:00 UTC, which a Sunday's week view does not show. */
    start: z.string(),
  }),
});
