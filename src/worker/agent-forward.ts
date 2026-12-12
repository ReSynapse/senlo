import { asc, eq } from "drizzle-orm";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import type { agentForwardInput } from "../core/contracts/agents.ts";
import { forwardComposition } from "../core/mail-forward.ts";
import { stageDraftOperation, type DraftActor } from "./agent-drafts.ts";
import { attachmentRows, copyDraftFiles } from "./attachments.ts";
import { mailbox } from "./db/schema/index.ts";
import type { AppEnv } from "./env.ts";
import { ownedMail } from "./mail-service.ts";

const MAX_DRAFT_TEXT = 100_000;
const MAX_SUBJECT = 998;

/**
 * Stages one owned message as a forward draft for human review (ADR 0262): the
 * web Forward's subject and quoted body, then the original's files copied on.
 * It never sends. Both steps are idempotent, so a retry with the same requestId
 * returns the same draft and copies only files still missing.
 */
export async function stageForwardDraft(
  c: Context<AppEnv>,
  actor: DraftActor,
  orgId: string,
  input: z.output<typeof agentForwardInput>,
) {
  const source = await ownedMail(c.var.db, orgId, input.id);
  if (source.folder === "drafts")
    throw new HTTPException(422, { message: "Forward a received or sent message, not a draft." });
  const boxes = await c.var.db
    .select({ id: mailbox.id, address: mailbox.address })
    .from(mailbox)
    .where(eq(mailbox.organizationId, orgId))
    // A stable fallback when the receiving mailbox is gone, so retries choose the same one.
    .orderBy(asc(mailbox.id));
  const forward = forwardComposition(source, boxes);
  const mailboxId = input.mailboxId ?? forward.mailboxId;
  if (!mailboxId) throw new HTTPException(422, { message: "This workspace has no mailbox." });
  const text = input.text ? `${input.text}${forward.text}` : forward.text;
  // Refuse here: a schema failure inside staging would read as an unknown outcome.
  if (text.length > MAX_DRAFT_TEXT)
    throw new HTTPException(413, {
      message: "This message is too long to forward as a draft. Forward it from the app.",
    });
  const operation = await stageDraftOperation(
    c,
    actor,
    orgId,
    "create",
    {
      requestId: input.requestId,
      mailboxId,
      to: input.to,
      cc: input.cc,
      bcc: input.bcc,
      // Parsed inbound subjects can hold line breaks that a draft subject refuses.
      subject: forward.subject.replace(/[\r\n]+/g, " ").slice(0, MAX_SUBJECT),
      text,
      replyToId: null,
    },
    { sign: false },
  );
  const files = await attachmentRows(c.env, orgId, source.id);
  let copied = 0,
    added = 0,
    notice: string | null = null;
  if (files.length && operation.available) {
    try {
      const before = new Set(
        (await attachmentRows(c.env, orgId, operation.id)).map((file) => file.id),
      );
      const attached = await copyDraftFiles(
        c.env,
        orgId,
        operation.id,
        source.id,
        files.map((file) => file.id),
      );
      copied = attached.length;
      added = attached.filter((file) => !before.has(file.id)).length;
    } catch (error) {
      if (!(error instanceof HTTPException)) throw error;
      // The draft stands. Say why files are missing (too large, quota, already sent),
      // or that a retry with the same requestId attaches the rest.
      notice =
        error.status >= 500
          ? "Some files could not be attached right now. Retry forward_message with the same requestId to attach them."
          : error.message;
    }
  } else if (files.length) notice = "The draft was removed, so no files were attached.";
  return {
    // Each newly attached file advances the draft's revision; report the one edits need.
    operation: { ...operation, appliedRevision: operation.appliedRevision + added },
    attachments: { copied, total: files.length },
    notice,
  };
}
