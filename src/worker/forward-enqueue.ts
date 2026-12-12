import { assertLiveService } from "./recovery-mode.ts";
import type { matchingForwardDestinations } from "./mail-forwarding.ts";
import type { AppBindings } from "./env.ts";

/** Copies waiting for category or invoice evidence become due after this grace. */
export const CATEGORY_FORWARD_GRACE_MS = 2 * 60 * 1000;
type Match = Awaited<ReturnType<typeof matchingForwardDestinations>>[number];
/** These statements join the incoming mail's publication batch. A rule or
 * destination changed since matching cannot authorize an old snapshot. Copies
 * that depend on category or invoice evidence wait as `classifying`.
 * Email Routing gives the Worker no trusted sender-authentication verdict, so
 * every other new instruction is held until an administrator releases it
 * (ADR 0105). */
export function forwardEnqueueStatements(
  env: AppBindings,
  source: { id: string; organizationId: string; mailboxId: string; envelopeFrom: string },
  matches: Match[],
  suppression: string | null,
  now: number,
) {
  assertLiveService(env);
  return matches.map((match) => {
    const id = crypto.randomUUID();
    return {
      id,
      statement: env.DB.prepare(`INSERT INTO forward_delivery
      (id, organization_id, mail_id, mailbox_id, destination_id, destination_revision, address_snapshot, envelope_from,
       matching_rules, state, phase, revision, attempts, next_attempt_at, lease_until, created_at, updated_at, reason, spam_blocked)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?,
        CASE WHEN m.spam_verdict = 'spam' OR m.folder = 'spam' THEN 'suppressed' ELSE ? END,
        'idle', 0, 0, ?, 0, ?, ?,
        CASE WHEN m.spam_verdict = 'spam' OR m.folder = 'spam' THEN 'spam_quarantine' ELSE ? END,
        CASE WHEN m.spam_verdict = 'spam' OR m.folder = 'spam' THEN 1 ELSE 0 END
      FROM mail m WHERE m.id = ? AND m.organization_id = ? AND m.mailbox_id = ? AND m.source = 'inbound'
        AND EXISTS (SELECT 1 FROM forward_destination WHERE id = ? AND organization_id = ? AND revision = ? AND state = 'verified' AND address = ?)
        AND EXISTS (SELECT 1 FROM forward_rule r JOIN json_each(?) snapshot
          ON r.id = json_extract(snapshot.value, '$.id') AND r.revision = json_extract(snapshot.value, '$.revision')
          WHERE r.organization_id = ? AND r.mailbox_id = ? AND r.destination_id = ? AND r.enabled = 1)
      ON CONFLICT(mail_id, destination_id) DO NOTHING`).bind(
        id,
        source.organizationId,
        source.id,
        source.mailboxId,
        match.destinationId,
        match.destinationRevision,
        match.address,
        source.envelopeFrom,
        JSON.stringify(match.matchingRules),
        suppression ? "suppressed" : match.awaitingCategory ? "classifying" : "held",
        match.awaitingCategory && !suppression ? now + CATEGORY_FORWARD_GRACE_MS : now,
        now,
        now,
        suppression ?? (match.awaitingCategory ? null : "sender_unverified"),
        source.id,
        source.organizationId,
        source.mailboxId,
        match.destinationId,
        source.organizationId,
        match.destinationRevision,
        match.address,
        JSON.stringify(match.matchingRules),
        source.organizationId,
        source.mailboxId,
        match.destinationId,
      ),
    };
  });
}
