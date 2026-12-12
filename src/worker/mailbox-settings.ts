import { and, asc, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  autoReplyActive,
  type AutoReplyInput,
  type MailboxSettings,
  type SignatureInput,
} from "../core/contracts/mailbox-settings.ts";
import type { Database } from "./db/client.ts";
import { mailbox, member } from "./db/schema/index.ts";

type Box = typeof mailbox.$inferSelect;

/** The configured company address takes priority only when present in the caller's workspace. */
export function preferredMailbox<T extends { address: string }>(
  mailboxes: readonly T[],
  ownerAddress?: string,
) {
  const address = ownerAddress?.trim().toLowerCase();
  return address ? mailboxes.find((box) => box.address.toLowerCase() === address) : undefined;
}
interface Actor {
  userId: string;
  role: string;
}

const isAdmin = (role: string) =>
  role.split(",").some((part) => part.trim() === "owner" || part.trim() === "admin");
/** A mailbox's own person, or a workspace owner or admin, edits its settings
 * (ADRs 0231, 0232). Every member reads them: they all send from the mailbox. */
const canEdit = (box: Pick<Box, "userId">, actor: Actor) =>
  isAdmin(actor.role) || box.userId === actor.userId;
/** The same rule inside the write, so a concurrent demotion or removal cannot save. */
const editAuthority = (organizationId: string, userId: string) =>
  sql`EXISTS (SELECT 1 FROM member a WHERE a.organization_id = ${organizationId} AND a.user_id = ${userId}
    AND (${mailbox.userId} = a.user_id OR instr(',' || replace(a.role, ' ', '') || ',', ',owner,') > 0
      OR instr(',' || replace(a.role, ' ', '') || ',', ',admin,') > 0))`;

/** The workspace's current members: only one of them can send an automatic reply. */
async function members(db: Database, organizationId: string) {
  const rows = await db
    .select({ userId: member.userId })
    .from(member)
    .where(eq(member.organizationId, organizationId));
  return new Set(rows.map((row) => row.userId));
}

function settings(box: Box, actor: Actor, now: number, current: Set<string>): MailboxSettings {
  const autoReply = {
    revision: box.autoReplyRevision,
    // A reply whose saving member left sends nothing, so it reads as off (ADR 0232).
    enabled: box.autoReplyEnabled && box.autoReplyBy !== null && current.has(box.autoReplyBy),
    subject: box.autoReplySubject,
    body: box.autoReplyBody,
    startsAt: box.autoReplyStartsAt,
    endsAt: box.autoReplyEndsAt,
    timezone: box.autoReplyTimezone,
  };
  return {
    mailboxId: box.id,
    address: box.address,
    name: box.name,
    yours: box.userId === actor.userId,
    canEdit: canEdit(box, actor),
    signature: box.signature,
    signatureLogoUrl: box.signatureLogoUrl,
    autoReply: { ...autoReply, active: autoReplyActive(autoReply, now) },
  };
}

export async function listMailboxSettings(
  db: Database,
  organizationId: string,
  actor: Actor,
  now = Date.now(),
) {
  const [boxes, current] = await Promise.all([
    db
      .select()
      .from(mailbox)
      .where(eq(mailbox.organizationId, organizationId))
      .orderBy(asc(mailbox.address)),
    members(db, organizationId),
  ]);
  return boxes.map((box) => settings(box, actor, now, current));
}

async function owned(db: Database, organizationId: string, id: string) {
  const [box] = await db
    .select()
    .from(mailbox)
    .where(and(eq(mailbox.id, id), eq(mailbox.organizationId, organizationId)))
    .limit(1);
  // A mailbox of another workspace does not exist here.
  if (!box) throw new HTTPException(404, { message: "Mailbox not found." });
  return box;
}

/** After a write that changed nothing: say why, with current authority. */
async function refusal(db: Database, organizationId: string, id: string, actor: Actor) {
  const box = await owned(db, organizationId, id);
  const [current] = await db
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, organizationId), eq(member.userId, actor.userId)))
    .limit(1);
  if (!current || !canEdit(box, { userId: actor.userId, role: current.role }))
    return new HTTPException(403, {
      message: "Only this mailbox's person, an owner or an admin can change this.",
    });
  return new HTTPException(409, {
    message: "These settings changed elsewhere. Reload them before saving again.",
  });
}

export async function saveSignature(
  db: Database,
  organizationId: string,
  id: string,
  actor: Actor,
  input: SignatureInput,
  now = Date.now(),
) {
  const box = await owned(db, organizationId, id);
  if (!canEdit(box, actor)) throw await refusal(db, organizationId, id, actor);
  const [saved] = await db
    .update(mailbox)
    .set({
      signature: input.signature,
      signatureLogoUrl: input.signature ? input.signatureLogoUrl : null,
    })
    .where(
      and(
        eq(mailbox.id, id),
        eq(mailbox.organizationId, organizationId),
        editAuthority(organizationId, actor.userId),
      ),
    )
    .returning();
  if (!saved) throw await refusal(db, organizationId, id, actor);
  return settings(saved, actor, now, await members(db, organizationId));
}

export async function saveAutoReply(
  db: Database,
  organizationId: string,
  id: string,
  actor: Actor,
  input: AutoReplyInput,
  now = Date.now(),
) {
  const box = await owned(db, organizationId, id);
  if (!canEdit(box, actor)) throw await refusal(db, organizationId, id, actor);
  const [saved] = await db
    .update(mailbox)
    .set({
      autoReplyEnabled: input.enabled,
      autoReplySubject: input.subject,
      autoReplyBody: input.body,
      autoReplyStartsAt: input.startsAt,
      autoReplyEndsAt: input.endsAt,
      autoReplyTimezone: input.timezone,
      autoReplyRevision: input.revision + 1,
      // Replies leave under this member's sending limits (ADR 0232).
      autoReplyBy: actor.userId,
    })
    .where(
      and(
        eq(mailbox.id, id),
        eq(mailbox.organizationId, organizationId),
        eq(mailbox.autoReplyRevision, input.revision),
        editAuthority(organizationId, actor.userId),
      ),
    )
    .returning();
  if (!saved) throw await refusal(db, organizationId, id, actor);
  return settings(saved, actor, now, await members(db, organizationId));
}
