import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { draftCreationResult, draftInput } from "../core/contracts/mail.ts";
import { draftCreation, mail } from "./db/schema/index.ts";
import type { AppEnv } from "./env.ts";
import { SECURITY_NOW_SQL } from "./account-security-clock.ts";
import { prepareDraftFields } from "./mail-service.ts";
import { draftQuotaError, quotaCheckedDraftBody } from "./storage-quota.ts";

type Ctx = Context<AppEnv>;
const denied = () =>
  new HTTPException(403, { message: "Draft access changed. Refresh before continuing." });
const conflict = () =>
  new HTTPException(409, {
    message: "This draft save was changed or cancelled. Check its saved result before continuing.",
  });

function boundPredicate(p: { sql: string; params: unknown[] }): SQL {
  const parts = p.sql.split("?");
  if (parts.length !== p.params.length + 1) throw new Error("Invalid security predicate.");
  const values: SQL[] = [];
  parts.forEach((part, i) => {
    values.push(sql.raw(part));
    if (i < p.params.length) values.push(sql`${p.params[i]}`);
  });
  return sql.join(values, sql.raw(""));
}
function authority(c: Ctx) {
  const current = c.var.session;
  if (!current) throw denied();
  const org = c.var.membership.organizationId,
    user = current.user.id;
  const guard = c.var.securityWriteScope?.predicate();
  return {
    org,
    user,
    predicate: and(
      sql`EXISTS(SELECT 1 FROM session s JOIN member m ON m.user_id=s.user_id AND m.organization_id=s.active_organization_id WHERE s.id=${current.session.id} AND s.user_id=${user} AND s.active_organization_id=${org} AND s.expires_at>${sql.raw(SECURITY_NOW_SQL)})`,
      guard ? boundPredicate(guard) : sql`1`,
    )!,
  };
}
async function assertAuthority(c: Ctx, a: ReturnType<typeof authority>) {
  if (!(await c.var.db.get<{ ok: number }>(sql`SELECT 1 AS ok WHERE ${a.predicate}`)))
    throw denied();
}
function key(a: ReturnType<typeof authority>, requestId: string) {
  return and(
    eq(draftCreation.userId, a.user),
    eq(draftCreation.organizationId, a.org),
    eq(draftCreation.requestId, requestId),
  );
}
async function lookup(c: Ctx, requestId: string) {
  const a = authority(c);
  const [row] = await c.var.db
    .select()
    .from(draftCreation)
    .where(and(key(a, requestId), a.predicate))
    .limit(1);
  const [message] = row?.mailId
    ? await c.var.db
        .select()
        .from(mail)
        .where(and(eq(mail.id, row.mailId), eq(mail.organizationId, a.org), a.predicate))
        .limit(1)
    : [];
  await assertAuthority(c, a);
  if (!row) return null;
  return {
    row,
    result: draftCreationResult.parse({
      creation: {
        requestId: row.requestId,
        state: row.state,
        mailId: row.mailId,
        createdAt: row.createdAt,
      },
      message: message ?? null,
    }),
  };
}
export async function readDraftCreation(c: Ctx, requestId: string) {
  const value = await lookup(c, requestId);
  if (!value) throw new HTTPException(404, { message: "Draft save not found." });
  return value.result;
}
/** Only exact installed D1 admission/identity failures can reconcile an atomic race. */
function admissionFailure(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    if (
      /^(?:D1_ERROR: )?(?:NOT NULL constraint failed: mail_draft_creation\.request_id|UNIQUE constraint failed: mail_draft_creation\.(?:id|mail_id|user_id, mail_draft_creation\.organization_id, mail_draft_creation\.request_id))(?:: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_(?:UNIQUE|NOTNULL|PRIMARYKEY)\))?)?$/.test(
        error.message,
      )
    )
      return true;
    error = error.cause;
  }
  return false;
}
async function fingerprint(input: z.output<typeof draftInput>) {
  const bytes = new TextEncoder().encode(JSON.stringify(input));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export async function createHumanDraft(c: Ctx, requestId: string, raw: z.input<typeof draftInput>) {
  const input = draftInput.parse(raw),
    inputHash = await fingerprint(input);
  const recover = async () => {
    const previous = await lookup(c, requestId);
    if (!previous) return null;
    if (
      previous.row.state !== "created" ||
      !previous.result.message ||
      previous.row.inputHash !== inputHash
    )
      throw conflict();
    return { message: previous.result.message, replayed: true };
  };
  const existing = await recover();
  if (existing) return existing;
  const a = authority(c);
  const { fields, parent } = await prepareDraftFields(c.var.db, a.org, input, c.env);
  const conditions = [
    a.predicate,
    sql`EXISTS(SELECT 1 FROM mailbox WHERE id=${input.mailboxId} AND organization_id=${a.org} AND address=${fields.from})`,
  ];
  if (parent)
    conditions.push(
      sql`EXISTS(SELECT 1 FROM mail WHERE id=${parent.id} AND organization_id=${a.org} AND send_revision=${parent.sendRevision} AND rfc_message_id IS ${parent.rfcMessageId} AND json(in_reply_to)=json(${JSON.stringify(parent.inReplyTo)}) AND json("references")=json(${JSON.stringify(parent.references)}))`,
    );
  const admitted = and(...conditions)!,
    id = crypto.randomUUID(),
    createdAt = Date.now();
  try {
    await c.var.db.batch([
      c.var.db.insert(draftCreation).values({
        id: crypto.randomUUID(),
        userId: a.user,
        organizationId: a.org,
        requestId: sql`CASE WHEN ${admitted} THEN ${requestId} ELSE NULL END`,
        mailId: id,
        state: "created",
        inputHash,
        createdAt,
      }),
      c.var.db.insert(mail).values({
        ...fields,
        text: quotaCheckedDraftBody(a.org, input.text),
        id,
        organizationId: a.org,
        senderName: c.var.session!.user.name,
        folder: "drafts",
        originFolder: "drafts",
        unread: false,
        receivedAt: new Date(createdAt).toISOString(),
      }),
    ]);
  } catch (error) {
    const quota = draftQuotaError(error);
    if (quota) throw quota;
    if (!admissionFailure(error)) throw error;
    const winner = await recover();
    if (winner) return winner;
    await assertAuthority(c, a);
    throw conflict();
  }
  const result = await recover();
  if (!result) throw new Error("Draft save receipt is unavailable.");
  return { ...result, replayed: false };
}
/** Whichever admission wins is final. A cancellation never deletes accepted mail. */
export async function cancelHumanDraftCreation(c: Ctx, requestId: string) {
  const a = authority(c);
  try {
    await c.var.db
      .insert(draftCreation)
      .values({
        id: crypto.randomUUID(),
        organizationId: a.org,
        userId: a.user,
        requestId: sql`CASE WHEN ${a.predicate} THEN ${requestId} ELSE NULL END`,
        state: "cancelled",
        mailId: null,
        inputHash: null,
        createdAt: Date.now(),
      })
      .onConflictDoNothing();
  } catch (error) {
    if (!admissionFailure(error)) throw error;
    await assertAuthority(c, a);
    throw conflict();
  }
  return readDraftCreation(c, requestId);
}
