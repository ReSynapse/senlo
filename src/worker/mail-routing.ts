import { and, asc, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import { domainName } from "../core/contracts/domains.ts";
import type { routingInput } from "../core/contracts/mail-routing.ts";
import type { Database } from "./db/client.ts";
import {
  addressGrant,
  domain,
  domainClaim,
  mailbox,
  mailDomainRouting,
} from "./db/schema/index.ts";
import { getOwnedDomain } from "./domains.ts";
import { grantedAddress } from "./address-grant-authority.ts";

function isLiteralOnlyDomain(name: string, configured: readonly string[]) {
  return configured.some((value) => {
    const parsed = domainName.safeParse(value);
    return parsed.success && parsed.data === name;
  });
}

async function claimedDomain(db: Database, domainId: string, name: string) {
  const [claim] = await db
    .select({ domainId: domainClaim.domainId })
    .from(domainClaim)
    .where(and(eq(domainClaim.name, name), eq(domainClaim.domainId, domainId)))
    .limit(1);
  return Boolean(claim);
}

export async function readMailRouting(
  db: Database,
  orgId: string,
  domainId: string,
  literalOnlyDomains: readonly string[] = [],
) {
  const owned = await getOwnedDomain(db, orgId, domainId);
  const [settings] = await db
    .select()
    .from(mailDomainRouting)
    .where(
      and(eq(mailDomainRouting.domainId, domainId), eq(mailDomainRouting.organizationId, orgId)),
    )
    .limit(1);
  const boxes = await db
    .select({ id: mailbox.id, address: mailbox.address, name: mailbox.name })
    .from(mailbox)
    .where(eq(mailbox.organizationId, orgId))
    .orderBy(asc(mailbox.address));
  return {
    revision: settings?.revision ?? 0,
    catchAllMailboxId: settings?.catchAllMailboxId ?? null,
    canRoute:
      !isLiteralOnlyDomain(owned.name, literalOnlyDomains) &&
      owned.state === "active" &&
      (await claimedDomain(db, owned.id, owned.name)),
    mailboxes: boxes,
  };
}

export async function writeMailRouting(
  db: Database,
  orgId: string,
  domainId: string,
  input: z.infer<typeof routingInput>,
  literalOnlyDomains: readonly string[] = [],
) {
  const owned = await getOwnedDomain(db, orgId, domainId);
  if (input.catchAllMailboxId) {
    if (isLiteralOnlyDomain(owned.name, literalOnlyDomains))
      throw new HTTPException(409, {
        message:
          "This domain supports checked literal addresses only. Catch-all cannot be enabled.",
      });
    if (owned.state !== "active" || !(await claimedDomain(db, owned.id, owned.name)))
      throw new HTTPException(409, {
        message: "Verify this domain and finish mail setup before enabling catch-all.",
      });
    const [box] = await db
      .select({ id: mailbox.id })
      .from(mailbox)
      .where(and(eq(mailbox.id, input.catchAllMailboxId), eq(mailbox.organizationId, orgId)))
      .limit(1);
    if (!box) throw new HTTPException(404, { message: "Mailbox not found." });
  }
  const [existing] = await db
    .select({ revision: mailDomainRouting.revision })
    .from(mailDomainRouting)
    .where(
      and(eq(mailDomainRouting.domainId, domainId), eq(mailDomainRouting.organizationId, orgId)),
    )
    .limit(1);
  if ((existing?.revision ?? 0) !== input.revision)
    throw new HTTPException(409, {
      message: "Routing changed. Refresh routing before saving again.",
    });
  const [saved] = await db
    .insert(mailDomainRouting)
    .values({
      domainId,
      organizationId: orgId,
      catchAllMailboxId: input.catchAllMailboxId,
      revision: input.revision + 1,
    })
    .onConflictDoUpdate({
      target: mailDomainRouting.domainId,
      set: { catchAllMailboxId: input.catchAllMailboxId, revision: input.revision + 1 },
      setWhere: and(
        eq(mailDomainRouting.organizationId, orgId),
        eq(mailDomainRouting.revision, input.revision),
      ),
    })
    .returning();
  if (!saved)
    throw new HTTPException(409, {
      message: "Routing changed. Refresh routing before saving again.",
    });
  return readMailRouting(db, orgId, domainId, literalOnlyDomains);
}

/** Exact addresses always win. A fallback requires a current claim and same-workspace mailbox. */
export async function resolveMailRecipient(db: Database, recipient: string, publicDomain?: string) {
  const address = recipient.trim().toLowerCase();
  const separator = address.lastIndexOf("@");
  if (separator < 1 || separator === address.length - 1) return null;
  const [exact] = await db.select().from(mailbox).where(eq(mailbox.address, address)).limit(1);
  const recipientDomain = address.slice(separator + 1);
  if (exact) {
    // Legacy public-domain mailboxes have deployment authority. Business-domain
    // mailboxes require their workspace's active, current claim on every receipt.
    if (publicDomain && recipientDomain === publicDomain) return exact;
    const [owned] = await db
      .select({ id: domain.id })
      .from(domain)
      .innerJoin(
        domainClaim,
        and(eq(domainClaim.domainId, domain.id), eq(domainClaim.name, domain.name)),
      )
      .where(
        and(
          eq(domain.name, recipientDomain),
          eq(domain.organizationId, exact.organizationId),
          eq(domain.state, "active"),
        ),
      )
      .limit(1);
    if (owned) return exact;
    // An address given by the domain's workspace lives in its holder's own workspace (ADR 0190).
    const [granted] = await db
      .select({ id: mailbox.id })
      .from(mailbox)
      .where(
        and(
          eq(mailbox.id, exact.id),
          grantedAddress(sql`${mailbox.id}`, sql`${mailbox.address}`, sql`${recipientDomain}`),
        ),
      )
      .limit(1);
    if (granted) return exact;
    // A revoked grant no longer holds the address: the domain's catch-all may take it.
    const [revoked] = await db
      .select({ id: addressGrant.id })
      .from(addressGrant)
      .where(and(eq(addressGrant.mailboxId, exact.id), eq(addressGrant.state, "revoked")))
      .limit(1);
    if (!revoked) return null;
  }
  if (publicDomain && recipientDomain === publicDomain) return null;
  const [fallback] = await db
    .select({ mailbox })
    .from(domain)
    .innerJoin(
      domainClaim,
      and(eq(domainClaim.domainId, domain.id), eq(domainClaim.name, domain.name)),
    )
    .innerJoin(
      mailDomainRouting,
      and(
        eq(mailDomainRouting.domainId, domain.id),
        eq(mailDomainRouting.organizationId, domain.organizationId),
      ),
    )
    .innerJoin(
      mailbox,
      and(
        eq(mailbox.id, mailDomainRouting.catchAllMailboxId),
        eq(mailbox.organizationId, domain.organizationId),
      ),
    )
    .where(and(eq(domain.name, recipientDomain), eq(domain.state, "active")))
    .limit(1);
  return fallback?.mailbox ?? null;
}
