import { assertLiveService } from "./recovery-mode.ts";
import { and, eq, lt, sql } from "drizzle-orm";
import { createDb, type Database } from "./db/client.ts";
import { attachmentSweep, mail, mailbox, mailOriginal } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { fileBucket } from "./attachments.ts";
import { workspaceObject } from "./object-encryption.ts";
import { HTTPException } from "hono/http-exception";
import { contentDigest } from "./mail-transfer.ts";
import { RETIRE_CONFLICT, retireUnreferenced } from "./object-purge.ts";
import { exactMailboxHolds, grantedAddress } from "./address-grant-authority.ts";

/** Re-check route ownership inside the mail publication transaction. */
export function receiptAuthority(
  db: Database,
  inbox: typeof mailbox.$inferSelect,
  address: string,
  publicDomain?: string,
) {
  const recipientDomain = address.slice(address.lastIndexOf("@") + 1);
  const publicAddress = Boolean(publicDomain && recipientDomain === publicDomain);
  return db
    .select({ id: mailbox.id })
    .from(mailbox)
    .where(
      and(
        eq(mailbox.id, inbox.id),
        eq(mailbox.organizationId, inbox.organizationId),
        sql`(
      (${mailbox.address} = ${address} AND (${publicAddress ? 1 : 0} = 1 OR EXISTS (
        SELECT 1 FROM mail_domain d JOIN domain_claim c ON c.domain_id = d.id AND c.name = d.name
        WHERE d.organization_id = ${inbox.organizationId} AND d.name = ${recipientDomain} AND d.state = 'active'
      ) OR ${grantedAddress(sql`${mailbox.id}`, sql`${mailbox.address}`, sql`${recipientDomain}`)})) OR (
        NOT ${exactMailboxHolds(sql`${address}`)} AND EXISTS (
          SELECT 1 FROM mail_domain d JOIN domain_claim c ON c.domain_id = d.id AND c.name = d.name
          JOIN mail_domain_routing r ON r.domain_id = d.id AND r.organization_id = d.organization_id
          WHERE d.organization_id = ${inbox.organizationId} AND d.name = ${recipientDomain} AND d.state = 'active'
            AND r.catch_all_mailbox_id = ${inbox.id}
        )
      )
    )`,
      ),
    )
    .limit(1)
    .toSQL();
}

export async function preserveIncomingOriginal(
  env: AppBindings,
  inbox: typeof mailbox.$inferSelect,
  mailId: string,
  bytes: Uint8Array,
  envelope: { from: string; to: string },
  receivedAt: string,
  /** The caller's digest of `bytes`, when it already has one. */
  digest?: string,
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    id = crypto.randomUUID(),
    sha256 = digest ?? (await contentDigest(bytes));
  const [original] = await db
    .insert(mailOriginal)
    .values({
      id,
      organizationId: inbox.organizationId,
      mailboxId: inbox.id,
      candidateMailId: mailId,
      source: "inbound",
      mimeKind: "original",
      ingestion: "inbound",
      sourceKey: sha256,
      copyKey: mailId,
      sha256,
      size: bytes.length,
      objectKey: `originals/${id}`,
      metadata: JSON.stringify({ format: "senlo-inbound-v1", envelope, receivedAt }),
      labels: [],
      state: "pending",
      createdAt: Date.now(),
    })
    .returning();
  // The put checks the recorded digest against the bytes before they are
  // sealed, and R2 checks its own checksum of what it stores, so the original
  // is not read back and decrypted while the message is still in memory.
  const stored = await fileBucket(env).put(original!.objectKey, bytes, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: workspaceObject(original!.organizationId),
    sha256,
  });
  if (!stored || stored.size !== original!.size)
    throw new HTTPException(503, {
      message: "Original message storage is unavailable. Restore it before continuing.",
    });
  return original!;
}

const DAY = 24 * 60 * 60 * 1000;
/** Raw form of `eligible()` below; binds the creation cutoff. */
const ABANDONED = `ingestion='inbound' AND created_at<? AND mail_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM mail m WHERE m.id=mail_original.candidate_mail_id
    AND m.organization_id=mail_original.organization_id)`;

/** Only abandoned/deleted inbound originals are eligible. Import journals keep
 * their own recovery evidence; live source mail always retains its original. */
export async function sweepInboundOriginals(env: AppBindings, now = Date.now()) {
  assertLiveService(env);
  if (!env.MAIL_FILES) return 0;
  const db = createDb(env.DB);
  const eligible = () =>
    and(
      eq(mailOriginal.ingestion, "inbound"),
      lt(mailOriginal.createdAt, now - DAY),
      sql`${mailOriginal.mailId} IS NULL`,
      sql`NOT EXISTS (SELECT 1 FROM ${mail} WHERE ${mail.id} = ${mailOriginal.candidateMailId} AND ${mail.organizationId} = ${mailOriginal.organizationId})`,
    );
  const rows = await db.select().from(mailOriginal).where(eligible()).limit(50);
  let removed = 0;
  for (const row of rows) {
    // The claim and the key's retirement commit together (ADR 0157). A
    // concurrently retained mail or changed lifecycle must win; late publication
    // checks this same row.
    const [, claimed] = (await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO object_purge(object_key,retired_at) SELECT object_key,? FROM mail_original
        WHERE id=? AND ${ABANDONED} ${RETIRE_CONFLICT}`,
      ).bind(now, row.id, now - DAY),
      env.DB.prepare(`DELETE FROM mail_original WHERE id=? AND ${ABANDONED} RETURNING id`).bind(
        row.id,
        now - DAY,
      ),
    ])) as [D1Result, D1Result<{ id: string }>];
    if (claimed.results.length) removed++;
  }
  // Cascading workspace deletion also removes journals, so find unreferenced
  // objects through a bounded cursor scan rather than relying on rows alone.
  const [position] = await db
    .select()
    .from(attachmentSweep)
    .where(eq(attachmentSweep.id, "originals"));
  const page = await env.MAIL_FILES.list({
    prefix: "originals/",
    limit: 50,
    ...(position?.cursor ? { cursor: position.cursor } : {}),
  });
  await retireUnreferenced(
    env.DB,
    page.objects
      .filter((object) => object.uploaded.getTime() < now - DAY)
      .map((object) => object.key),
    now,
  );
  const cursor = page.truncated ? page.cursor : null;
  await db
    .insert(attachmentSweep)
    .values({ id: "originals", cursor })
    .onConflictDoUpdate({ target: attachmentSweep.id, set: { cursor } });
  return removed;
}
