import { and, eq, sql, type SQL } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import type { z } from "zod";
import type { AppBindings, AppEnv } from "./env.ts";
import {
  agentDraftCreateInput,
  agentDraftEditInput,
  agentDraftReceipt,
} from "../core/contracts/agents.ts";
import { draftInput } from "../core/contracts/mail.ts";
import { signatureBlock, signatureTail } from "../core/contracts/mailbox-settings.ts";
import { appPath } from "../core/agent-results.ts";
import { agentDraftOperation, mail, mailbox } from "./db/schema/index.ts";
import { ownedMail, prepareDraftFields } from "./mail-service.ts";
import { consentScopes } from "./oauth-scopes.ts";
import { createDb } from "./db/client.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { draftQuotaError, quotaCheckedDraftBody } from "./storage-quota.ts";

import {
  expiredDraftIntent,
  EXPIRED_DRAFT_INTENT as EXPIRED_INTENT,
  retainedDraftIntentPage,
  draftErasureBudget,
} from "./agent-draft-retention.ts";

/** Original draft choices are kept only while a client may still be retrying. */
export const AGENT_DRAFT_INTENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export { expiredDraftIntent } from "./agent-draft-retention.ts";
async function sameIntent(c: Ctx, row: typeof agentDraftOperation.$inferSelect, intent: string) {
  if (!row.intent.startsWith(EXPIRED_INTENT)) return row.intent === intent;
  return row.intent === (await expiredDraftIntent(c.env.BETTER_AUTH_SECRET, row.id, intent));
}
/** Nightly, bounded: replace retained draft choices with their content-free fence. */
export async function expireAgentDraftIntents(env: AppBindings, now = Date.now(), limit = 200) {
  assertLiveService(env);
  const db = createDb(env.DB);
  const rows = await retainedDraftIntentPage(
    env.DB,
    "created_at<? OR NOT EXISTS (SELECT 1 FROM mail m WHERE m.id=agent_draft_operation.mail_id AND m.organization_id=agent_draft_operation.organization_id)",
    [now - AGENT_DRAFT_INTENT_RETENTION_MS],
    draftErasureBudget(limit),
  );
  if (!rows.length) return 0;
  // Digests first: an awaited Drizzle builder would execute instead of batching.
  const fences = await Promise.all(
    rows.map((row) => expiredDraftIntent(env.BETTER_AUTH_SECRET, row.id, row.intent)),
  );
  const updates = rows.map((row, i) =>
    db
      .update(agentDraftOperation)
      .set({ intent: fences[i]! })
      .where(and(eq(agentDraftOperation.id, row.id), eq(agentDraftOperation.intent, row.intent))),
  );
  await db.batch(updates as [(typeof updates)[number], ...typeof updates]);
  return rows.length;
}

type Ctx = Context<AppEnv>;
type DraftBody = z.infer<typeof draftInput>;

/** Any `-- ` signature line: the agent or the person already signed this text. */
const SIGNED = /(^|\n)-- ?\n/;
const MAX_DRAFT_TEXT = 100_000;

/**
 * Agents cannot read mailbox signatures, so staging signs for them the way the
 * composer signs a new message (ADR 0267): the configured signature and its
 * logo go under text that carries no `-- ` line. An edit signs only a draft
 * that was signed before, so a signature the person removed stays removed, and
 * keeps the draft's logo while its signature is untouched.
 */
export function signAgentDraft(
  body: DraftBody,
  sender: Pick<typeof mailbox.$inferSelect, "id" | "signature" | "signatureLogoUrl">,
  current?: Pick<typeof mail.$inferSelect, "mailboxId" | "text" | "signatureLogoUrl">,
): DraftBody {
  const block = signatureBlock(sender.signature);
  let text = body.text;
  if (block && !SIGNED.test(text) && (!current || signatureTail(current.text))) {
    const signed = text.trimEnd() + block;
    if (signed.length <= MAX_DRAFT_TEXT) text = signed;
  }
  if (body.signatureLogoUrl !== undefined) return { ...body, text };
  const tail = signatureTail(text);
  const logo =
    current?.mailboxId === sender.id &&
    current.signatureLogoUrl &&
    tail === signatureTail(current.text)
      ? current.signatureLogoUrl
      : block && sender.signatureLogoUrl && text.endsWith(block)
        ? sender.signatureLogoUrl
        : null;
  return { ...body, text, signatureLogoUrl: logo };
}
type Kind = "create" | "edit";
export type DraftActor =
  | { kind: "webmcp" }
  | { kind: "mcp"; clientId: string; grantId: string; scopes: ReadonlySet<string> };
const clientKey = (a: DraftActor) => (a.kind === "webmcp" ? "webmcp" : `mcp:${a.clientId}`);
const denied = () =>
  new HTTPException(403, {
    message: "Draft access changed. Reconnect or refresh before continuing.",
  });
const draftNotFound = () => new HTTPException(404, { message: "Draft not found." });

/**
 * Agents act for one person: they may revise only drafts that person started,
 * in the app or through an agent (ADR 0201). Another member's draft reads as not
 * found, so mail content cannot steer an agent into someone else's message.
 */
function authoredBy(userId: string, orgId: string, id: string): SQL {
  return sql`(EXISTS(SELECT 1 FROM mail_draft_creation WHERE mail_id=${id} AND organization_id=${orgId} AND user_id=${userId} AND state='created') OR EXISTS(SELECT 1 FROM agent_draft_operation WHERE mail_id=${id} AND organization_id=${orgId} AND user_id=${userId} AND kind='create'))`;
}

/** Bind a trusted guard's SQL/parameters without interpolating any caller text. */
function boundPredicate(p: { sql: string; params: unknown[] }) {
  const parts = p.sql.split("?");
  if (parts.length !== p.params.length + 1) throw new Error("Invalid security predicate.");
  const out: SQL[] = [];
  parts.forEach((part, i) => {
    out.push(sql.raw(part));
    if (i < p.params.length) out.push(sql`${p.params[i]}`);
  });
  return sql.join(out, sql.raw(""));
}

async function authority(c: Ctx, actor: DraftActor, orgId: string, kind: Kind): Promise<SQL> {
  const current = c.var.session;
  if (!current) throw denied();
  const userId = current.user.id,
    sessionId = current.session.id;
  const clauses = [
    sql`EXISTS(SELECT 1 FROM member WHERE organization_id=${orgId} AND user_id=${userId})`,
    sql`EXISTS(SELECT 1 FROM session WHERE id=${sessionId} AND user_id=${userId} AND expires_at>unixepoch('subsec')*1000)`,
  ];
  if (actor.kind === "webmcp") {
    clauses.push(
      sql`EXISTS(SELECT 1 FROM session WHERE id=${sessionId} AND active_organization_id=${orgId})`,
    );
  } else {
    const scope = kind === "create" ? "mail:draft" : "mail:manage";
    if (!actor.scopes.has(scope)) throw denied();
    const row = await c.env.DB.prepare(
      "SELECT g.scopes,g.created_at,g.updated_at FROM oauth_consent g JOIN oauth_client v ON v.client_id=g.client_id WHERE g.id=? AND g.client_id=? AND g.user_id=? AND v.disabled=0",
    )
      .bind(actor.grantId, actor.clientId, userId)
      .first<{ scopes: string; created_at: number; updated_at: number }>();
    let decoded: unknown;
    try {
      decoded = row ? JSON.parse(row.scopes) : null;
    } catch {
      decoded = null;
    }
    if (!row || !consentScopes(decoded).includes(scope)) throw denied();
    clauses.push(
      sql`EXISTS(SELECT 1 FROM oauth_consent g JOIN oauth_client v ON v.client_id=g.client_id WHERE g.id=${actor.grantId} AND g.client_id=${actor.clientId} AND g.user_id=${userId} AND v.disabled=0 AND CAST(g.scopes AS BLOB)=CAST(${row.scopes} AS BLOB) AND g.created_at=${row.created_at} AND g.updated_at=${row.updated_at})`,
    );
  }
  const guard = c.var.securityWriteScope;
  if (guard) clauses.push(boundPredicate(guard.predicate()));
  const result = and(...clauses)!;
  if (!(await c.var.db.get<{ ok: number }>(sql`SELECT 1 AS ok WHERE ${result}`))) throw denied();
  return result;
}

function key(c: Ctx, actor: DraftActor, orgId: string, requestId: string) {
  return and(
    eq(agentDraftOperation.userId, c.var.session!.user.id),
    eq(agentDraftOperation.organizationId, orgId),
    eq(agentDraftOperation.clientKey, clientKey(actor)),
    eq(agentDraftOperation.requestId, requestId),
  );
}
async function stored(c: Ctx, actor: DraftActor, orgId: string, requestId: string) {
  const [row] = await c.var.db
    .select()
    .from(agentDraftOperation)
    .where(key(c, actor, orgId, requestId))
    .limit(1);
  return row;
}
async function receipt(
  c: Ctx,
  actor: DraftActor,
  orgId: string,
  row: typeof agentDraftOperation.$inferSelect,
) {
  const admitted = await authority(c, actor, orgId, row.kind);
  const live = await c.var.db.get<{ available: number }>(
    sql`SELECT EXISTS(SELECT 1 FROM mail WHERE id=${row.mailId} AND organization_id=${orgId}) AS available WHERE ${admitted}`,
  );
  if (!live) throw denied();
  // The immutable ID is retained even when its message was discarded/deleted.
  return agentDraftReceipt.parse({
    requestId: row.requestId,
    kind: row.kind,
    id: row.mailId,
    appliedRevision: row.appliedRevision,
    available: Boolean(live.available),
    url: (c.env.APP_URL || new URL(c.req.url).origin) + appPath(orgId, "mail", row.mailId),
  });
}
export async function findAgentDraftOperation(
  c: Ctx,
  actor: DraftActor,
  orgId: string,
  requestId: string,
) {
  if (!c.var.session) throw denied();
  const row = await stored(c, actor, orgId, requestId);
  if (!row) throw new HTTPException(404, { message: "Draft operation not found." });
  return receipt(c, actor, orgId, row);
}

export async function stageDraftOperation(
  c: Ctx,
  actor: DraftActor,
  orgId: string,
  kind: Kind,
  raw: z.input<typeof agentDraftCreateInput> | z.input<typeof agentDraftEditInput>,
  // A forward is unsigned, like the web Forward: a signature would land under the original.
  { sign = true }: { sign?: boolean } = {},
) {
  const parsed =
    kind === "create" ? agentDraftCreateInput.parse(raw) : agentDraftEditInput.parse(raw);
  const { requestId } = parsed;
  const edit = kind === "edit" ? agentDraftEditInput.parse(parsed) : null;
  const input = draftInput.parse(parsed);
  // Fixed field order/defaults bind semantic input, not JSON wire whitespace.
  const intent = JSON.stringify({
    version: 1,
    kind,
    id: edit?.id ?? null,
    expectedRevision: edit?.expectedRevision ?? null,
    draft: input,
  });
  await authority(c, actor, orgId, kind);
  const recover = async () => {
    const row = await stored(c, actor, orgId, requestId);
    if (!row) return null;
    await authority(c, actor, orgId, row.kind);
    if (row.kind !== kind || !(await sameIntent(c, row, intent)))
      throw new HTTPException(409, {
        message: "This draft request ID already belongs to different choices.",
      });
    return receipt(c, actor, orgId, row);
  };
  const previous = await recover();
  if (previous) return previous;
  const current = edit ? await ownedMail(c.var.db, orgId, edit.id) : undefined;
  if (
    edit &&
    (!current ||
      !(await c.var.db.get<{ ok: number }>(
        sql`SELECT 1 AS ok WHERE ${authoredBy(c.var.session!.user.id, orgId, edit.id)}`,
      )))
  )
    throw draftNotFound();
  if (
    current &&
    (current.folder !== "drafts" ||
      current.deliveryState !== "idle" ||
      current.sendRevision !== edit!.expectedRevision)
  )
    throw new HTTPException(409, {
      message: "Draft changed. Read its current revision before editing.",
    });
  if (edit && input.replyToId === edit.id)
    throw new HTTPException(422, { message: "A draft cannot reply to itself." });
  // The intent binds what the agent sent; the stored text carries the signature.
  const [sender] = await c.var.db
    .select({
      id: mailbox.id,
      signature: mailbox.signature,
      signatureLogoUrl: mailbox.signatureLogoUrl,
    })
    .from(mailbox)
    .where(and(eq(mailbox.id, input.mailboxId), eq(mailbox.organizationId, orgId)))
    .limit(1);
  const body = sign && sender ? signAgentDraft(input, sender, current) : input;
  const { fields, parent } = await prepareDraftFields(c.var.db, orgId, body, c.env, current);
  const admitted = await authority(c, actor, orgId, kind);
  const id = edit?.id ?? crypto.randomUUID(),
    revision = edit ? edit.expectedRevision + 1 : 0;
  const conditions = [
    admitted,
    sql`EXISTS(SELECT 1 FROM mailbox WHERE id=${body.mailboxId} AND organization_id=${orgId} AND address=${fields.from})`,
  ];
  if (parent)
    conditions.push(
      sql`EXISTS(SELECT 1 FROM mail WHERE id=${parent.id} AND organization_id=${orgId} AND send_revision=${parent.sendRevision} AND rfc_message_id IS ${parent.rfcMessageId} AND json(in_reply_to)=json(${JSON.stringify(parent.inReplyTo)}) AND json("references")=json(${JSON.stringify(parent.references)}))`,
    );
  if (edit)
    conditions.push(
      sql`EXISTS(SELECT 1 FROM mail WHERE id=${id} AND organization_id=${orgId} AND folder='drafts' AND delivery_state='idle' AND send_revision=${edit.expectedRevision})`,
      authoredBy(c.var.session!.user.id, orgId, id),
    );
  const predicate = and(...conditions)!;
  try {
    // NULL violates the required intent column: a failed authority/CAS rolls
    // back the entire batch, including the immutable operation and mail write.
    const insert = c.var.db.insert(agentDraftOperation).values({
      id: crypto.randomUUID(),
      userId: c.var.session!.user.id,
      organizationId: orgId,
      clientKey: clientKey(actor),
      requestId,
      kind,
      intent: sql`CASE WHEN ${predicate} THEN ${intent} ELSE NULL END`,
      mailId: id,
      appliedRevision: revision,
      createdAt: Date.now(),
    });
    if (edit) {
      await c.var.db.batch([
        insert,
        c.var.db
          .update(mail)
          .set({
            ...fields,
            text: quotaCheckedDraftBody(orgId, body.text, sql`length(CAST(${mail.text} AS BLOB))`),
            sendRevision: revision,
          })
          .where(
            and(
              eq(mail.id, id),
              eq(mail.organizationId, orgId),
              eq(mail.folder, "drafts"),
              eq(mail.deliveryState, "idle"),
              eq(mail.sendRevision, edit.expectedRevision),
            ),
          ),
      ]);
    } else {
      await c.var.db.batch([
        insert,
        c.var.db.insert(mail).values({
          ...fields,
          text: quotaCheckedDraftBody(orgId, body.text),
          id,
          organizationId: orgId,
          senderName: c.var.session!.user.name,
          folder: "drafts",
          originFolder: "drafts",
          unread: false,
          receivedAt: new Date().toISOString(),
        }),
      ]);
    }
  } catch (error) {
    const quota = draftQuotaError(error);
    if (quota) throw quota;
    // Only known SQLite admission/identity conflicts may reconcile here.
    // Unknown storage/transport outcomes remain unknown for explicit lookup.
    if (
      !(error instanceof Error) ||
      !/NOT NULL constraint failed: agent_draft_operation\.intent|UNIQUE constraint failed: agent_draft_operation\./.test(
        error.message,
      )
    )
      throw error;
    const committed = await recover();
    if (committed) return committed;
    await authority(c, actor, orgId, kind);
    throw new HTTPException(409, {
      message: "Draft or connection changed before saving. Refresh before trying again.",
    });
  }
  const result = await recover();
  if (!result) throw new Error("Draft operation result is unavailable; recover its request ID.");
  return result;
}

/** MCP SDK serializes thrown error messages. Unknown errors must stay private. */
/** A draft write whose outcome is unknown; agents recover it by its exact request ID. */
export class UnconfirmedDraftError extends Error {}

export async function safeAgentDraftTool<T>(c: Ctx, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof HTTPException && error.status >= 400 && error.status < 500) throw error;
    c.var.log.warn("agent.draft_result_unconfirmed", { outcome: "unknown" });
    throw new UnconfirmedDraftError(
      "Draft result is unconfirmed. Keep the same requestId and use get_draft_operation; do not create a replacement with a new requestId.",
    );
  }
}
