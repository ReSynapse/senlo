import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

export const createForwardingPreview = defineEndpoint({
  method: "POST",
  path: "/api/dev/forwarding",
  maxRequestBytes: 4096,
  body: z.object({
    mailboxId: z.string().min(1).max(64),
    mode: z.enum(["held", "accepted", "failed", "unknown", "loop"]),
    /** Fixed synthetic invoice, never an arbitrary message/provider override. */
    invoice: z.enum(["match", "missing", "low"]).optional(),
    details: z.enum(["match", "missing", "low"]).optional(),
    /** Fixed next-step contract captures; never a live inference bypass. */
    nextSteps: z
      .enum(["task-first", "meeting-first", "none", "ambiguous", "undated-task"])
      .optional(),
    /** Spam filter rehearsal: a fixed model spam answer, or a Cloudflare-verified sender. */
    spam: z.enum(["model", "verified"]).optional(),
    /** Deliver to the mailbox's own address instead of the catch-all fixture, as
     * personal mail arrives; the automatic reply rehearsal uses it with `verified`. */
    direct: z.boolean().optional(),
    /** Adds a fixed HTML part with one picture and one tracking pixel, both on
     * images.example, so the reader's image policy can be rehearsed. */
    html: z.boolean().optional(),
    /** Category suggestion rehearsal: an unsure Work pick, or a fitting new Newsletters category. */
    suggest: z.enum(["existing", "new"]).optional(),
  }),
  response: z.object({
    fixture: z.literal(true),
    mailId: z.string(),
    deliveryIds: z.array(z.string()),
  }),
});
