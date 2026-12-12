import { sql, type SQL } from "drizzle-orm";

/**
 * Address authority from a grant (ADR 0190): the mailbox holds an `active` grant
 * for exactly this address, and the granting workspace still owns the domain
 * with an active, current claim. A revoked grant, a lapsed domain or a moved
 * claim ends receiving, sending, forwarding and sign-in by that address on the
 * next request. Arguments are SQL expressions in the caller's statement.
 */
export function grantedAddress(mailboxId: SQL, address: SQL, domainName: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM address_grant ag
    JOIN mail_domain agd ON agd.id = ag.domain_id AND agd.organization_id = ag.organization_id
    JOIN domain_claim agc ON agc.domain_id = agd.id AND agc.name = agd.name
    WHERE ag.mailbox_id = ${mailboxId} AND ag.state = 'active' AND ag.address = ${address}
      AND agd.state = 'active' AND agd.name = ${domainName})`;
}

/**
 * True when an exact mailbox for this address still takes delivery precedence.
 * A mailbox whose grant was revoked keeps its owner's history but no longer
 * holds the address, so the domain's catch-all may receive it instead.
 */
export function exactMailboxHolds(address: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM mailbox exact WHERE exact.address = ${address}
    AND NOT EXISTS (SELECT 1 FROM address_grant rg WHERE rg.mailbox_id = exact.id AND rg.state = 'revoked'))`;
}
