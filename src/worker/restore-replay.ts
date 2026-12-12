/**
 * Restore replay and reconcile (ADR 0157, ADR 0158). After a D1 Time Travel
 * restore to T, `replayStatements` re-applies every erasure journalled at or
 * after T (less `REPLAY_MARGIN_MS`), without re-checking eligibility, and `reconcileStatements` turns
 * outbound work that was in flight at T into unknown work for human review and
 * revokes every session and agent token. Only `scripts/operator/restore.ts`
 * runs these, while the environment is in recovery mode. Every statement is
 * idempotent, so a lost reply is recovered by running the command again.
 * It loads no Worker runtime, so the operator script can import it.
 */
import { ERASURE_KINDS, type ErasureEntry, type ErasureKind } from "./erasure-journal.ts";
import { NOTION_ERASED_TITLE, NOTION_TASK_ERASURE } from "./notion-task-erasure.ts";
import { KEY_COLUMNS } from "./object-references.ts";

export interface ReplayStatement {
  sql: string;
  params: (string | number | null)[];
}

const ID = /^[A-Za-z0-9_-]{8,64}$/;
const KEY = /^v1\/\d{4}-\d{2}-\d{2}\/\d{13}-[A-Za-z0-9_-]{8,64}\.json$/;
const FIELDS = ["committedAt", "id", "kind", "organizationId", "subjects", "userId", "v"];

/** Strictly parses one journal object; anything unexpected is refused. */
export function parseJournalEntry(key: string, text: string): ErasureEntry {
  if (!KEY.test(key)) throw new Error("Journal key is not v1/<day>/<ms>-<id>.json.");
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error("Journal entry is not JSON.");
  }
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).sort().join() !== FIELDS.join() ||
    value.v !== 1
  )
    throw new Error("Journal entry has unexpected fields.");
  const { id, kind, userId, organizationId, subjects, committedAt } = value;
  const optionalId = (item: unknown) =>
    item === null || (typeof item === "string" && ID.test(item));
  if (
    typeof id !== "string" ||
    !ID.test(id) ||
    !(ERASURE_KINDS as readonly unknown[]).includes(kind) ||
    !optionalId(userId) ||
    !optionalId(organizationId) ||
    !Array.isArray(subjects) ||
    subjects.length > 1000 ||
    !subjects.every((item) => typeof item === "string" && ID.test(item)) ||
    typeof committedAt !== "number" ||
    !Number.isSafeInteger(committedAt)
  )
    throw new Error("Journal entry is malformed.");
  const entry: ErasureEntry = {
    id,
    kind: kind as ErasureKind,
    userId: userId as string | null,
    organizationId: organizationId as string | null,
    subjects: subjects as string[],
    committedAt,
  };
  const day = new Date(committedAt).toISOString().slice(0, 10);
  if (key !== `v1/${day}/${String(committedAt).padStart(13, "0")}-${id}.json`)
    throw new Error("Journal key does not match its entry.");
  const needs = (field: "userId" | "organizationId") => {
    if (!entry[field]) throw new Error(`Journal entry ${kind} needs ${field}.`);
  };
  if (
    [
      "mail_deleted",
      "drive_deleted",
      "notion_disconnected",
      "workspace_deleted",
      "invitation_canceled",
      "forward_rule_removed",
      "forward_destination_disabled",
      "mail_filter_removed",
      "category_deleted",
      "event_deleted",
      "event_occurrence_removed",
      "calendar_removed",
      "calendar_feed_revoked",
    ].includes(entry.kind)
  )
    needs("organizationId");
  else if (entry.kind === "member_removed" || entry.kind === "member_role_changed") {
    needs("organizationId");
    needs("userId");
  } else needs("userId");
  if (
    entry.kind === "member_role_changed" &&
    !(entry.subjects.length && entry.subjects.every((role) => MEMBER_ROLES.includes(role)))
  )
    throw new Error("Journal entry member_role_changed needs its roles.");
  return entry;
}
const MEMBER_ROLES = ["role-owner", "role-admin", "role-member"];

/** How far before the restore point replay starts. An entry's time is taken
 * just before its batch commits (or just after, for Better Auth's own
 * writes), and the restore point and Worker clocks can differ, so an erasure
 * that committed at the restore point may carry a slightly earlier time.
 * Replaying a few extra minutes is safe: every statement is idempotent and at
 * worst repeats a removal the restored database already holds. */
export const REPLAY_MARGIN_MS = 5 * 60_000;

/** Entries committed at or after the restore point less the margin, in commit order. */
export function entriesSince(entries: ErasureEntry[], since: number) {
  const seen = new Set<string>();
  return entries
    .filter((entry) => entry.committedAt >= since - REPLAY_MARGIN_MS)
    .filter((entry) => !seen.has(entry.id) && seen.add(entry.id))
    .sort((a, b) => a.committedAt - b.committedAt || a.id.localeCompare(b.id));
}

const RETIRE =
  "ON CONFLICT(object_key) DO UPDATE SET retired_at=max(retired_at,excluded.retired_at)";

/** Retires every stored key the listed workspaces reference, then deletes
 * them; the rows cascade. Retiring first means their files wait in
 * `object_purge` rather than for an orphan listing to find them. */
export function workspaceErasureStatements(workspaces: string[], at: number): ReplayStatement[] {
  const listed = JSON.stringify(workspaces);
  return [
    // One statement per column: D1 caps compound SELECTs at five terms.
    ...KEY_COLUMNS.map(([table, column]) => ({
      sql: `INSERT INTO object_purge(object_key,retired_at) SELECT ${column},? FROM ${table}
        WHERE organization_id IN (SELECT value FROM json_each(?)) AND ${column} IS NOT NULL ${RETIRE}`,
      params: [at, listed],
    })),
    {
      sql: "DELETE FROM organization WHERE id IN (SELECT value FROM json_each(?))",
      params: [listed],
    },
  ];
}

/** Binds user, org (null for every workspace): the person's own Drive items. */
const PERSONAL_DRIVE =
  "SELECT id FROM drive_item WHERE owner_user_id=?1 AND (?2 IS NULL OR organization_id=?2)";
/** Retires the stored versions of a person's own Drive files at `at`. */
function personalDriveRetirement(user: string, org: string | null, at: number): ReplayStatement {
  return {
    sql: `INSERT INTO object_purge(object_key,retired_at) SELECT object_key,?3 FROM drive_version
      WHERE item_id IN (${PERSONAL_DRIVE}) ${RETIRE}`,
    params: [user, org, at],
  };
}

/** A member leaves or is removed: their own Drive files in that workspace go
 * with the membership (ADR 0217). Removal, leaving and replay share these. */
/** What a person leaves behind on a workspace's addresses goes with them
 * (ADR 0232): an automatic reply they saved is switched off, since it sent as
 * them, and their own address loses their signature, which other members would
 * otherwise keep sending. `org` null covers every workspace (account deletion). */
export function departedMailboxStatements(org: string | null, user: string): ReplayStatement[] {
  const scope = org === null ? "" : " AND organization_id=?";
  const params = org === null ? [user] : [user, org];
  return [
    {
      sql: `UPDATE mailbox SET auto_reply_enabled=0,auto_reply_by=NULL,auto_reply_revision=auto_reply_revision+1 WHERE auto_reply_by=?${scope}`,
      params,
    },
    { sql: `UPDATE mailbox SET signature='' WHERE user_id=?${scope}`, params },
  ];
}

export function memberRemovalStatements(org: string, user: string, at: number): ReplayStatement[] {
  return [
    ...departedMailboxStatements(org, user),
    personalDriveRetirement(user, org, at),
    {
      sql: "DELETE FROM drive_item WHERE organization_id=? AND owner_user_id=?",
      params: [org, user],
    },
    { sql: "DELETE FROM member WHERE organization_id=? AND user_id=?", params: [org, user] },
  ];
}

/** Account deletion's provider and row erasure. The Worker's guarded batch
 * (`account-deletion.ts`) and replay share these statements. */
export function accountErasureStatements(
  userId: string,
  removedWorkspaces: string[],
  now: number,
): ReplayStatement[] {
  return [
    {
      sql: "UPDATE notion_mapping SET enabled=0,revision=revision+1,updated_at=? WHERE connection_id IN (SELECT id FROM notion_connection WHERE connected_by=?)",
      params: [now, userId],
    },
    {
      sql: `UPDATE notion_connection SET ${NOTION_REVOKED},connected_by=NULL WHERE connected_by=?`,
      params: [now, userId],
    },
    // Workspace-owned rows and journals cascade from the organization; its
    // stored files are retired first.
    ...workspaceErasureStatements(removedWorkspaces, now),
    { sql: "DELETE FROM verification WHERE value=?", params: [userId] },
    // Invitations addressed to this account's email, from any workspace.
    {
      sql: "DELETE FROM invitation WHERE lower(email)=(SELECT lower(email) FROM user WHERE id=?)",
      params: [userId],
    },
    // Personal Drive items in workspaces the person leaves cascade from the
    // user row; their stored files are retired first.
    personalDriveRetirement(userId, null, now),
    // In workspaces that stay, the person's automatic replies and signature go.
    ...departedMailboxStatements(null, userId),
    // Sessions, credentials, factors, proofs, OAuth consents/tokens/clients,
    // memberships, agent draft journals and event-creation journals cascade.
    { sql: "DELETE FROM user WHERE id=?", params: [userId] },
  ];
}
const NOTION_REVOKED =
  "state='revoked',active_connect_intent_id=NULL,access_ciphertext=NULL,refresh_ciphertext=NULL,token_generation=token_generation+1,refresh_state='idle',refresh_attempt_token=NULL,refresh_lease_until=0,revision=revision+1,updated_at=?";

/** Binds item, org: a Drive item and every item beneath it. */
const DRIVE_SUBTREE = `WITH RECURSIVE t(id) AS (SELECT id FROM drive_item WHERE id=?1 AND organization_id=?2
  UNION SELECT d.id FROM drive_item d JOIN t ON d.parent_id=t.id WHERE d.organization_id=?2) SELECT id FROM t`;

/** Removes a Drive item and everything beneath it, retiring their stored
 * files at `at`. Delete forever, the Trash sweep and replay share these. */
export function driveDeletion(org: string, item: string, at: number): ReplayStatement[] {
  return [
    {
      sql: `INSERT INTO object_purge(object_key,retired_at) SELECT object_key,?3 FROM drive_version
        WHERE organization_id=?2 AND item_id IN (${DRIVE_SUBTREE}) ${RETIRE}`,
      params: [item, org, at],
    },
    {
      sql: `DELETE FROM drive_item WHERE organization_id=?2 AND id IN (${DRIVE_SUBTREE})`,
      params: [item, org],
    },
  ];
}

/** Delete forever, as recorded: no Trash, delivery or reply check. Bytes are
 * retired with the original deletion time. Agent intents get a random
 * expired digest because the HMAC secret is not available offline. */
function mailDeletion(org: string, mail: string, at: number): ReplayStatement[] {
  return [
    {
      sql: `INSERT INTO object_purge(object_key,retired_at)
        SELECT object_key,? FROM mail_attachment WHERE mail_id=? AND organization_id=? AND substr(object_key,1,12)='attachments/'
        UNION ALL SELECT object_key,? FROM mail_original WHERE mail_id=? AND organization_id=? AND ingestion='inbound' AND substr(object_key,1,10)='originals/'
        ${RETIRE}`,
      params: [at, mail, org, at, mail, org],
    },
    {
      sql: "UPDATE agent_draft_operation SET intent='expired-v1:'||lower(hex(randomblob(32))) WHERE organization_id=? AND mail_id=? AND intent NOT LIKE 'expired-v1:%'",
      params: [org, mail],
    },
    {
      sql: "UPDATE mail_send_attempt SET snapshot=json_set(snapshot,'$.to','','$.cc','','$.bcc','','$.subject','') WHERE mail_id=? AND organization_id=?",
      params: [mail, org],
    },
    {
      sql: NOTION_TASK_ERASURE,
      params: [NOTION_ERASED_TITLE, org, org, mail],
    },
    {
      sql: "DELETE FROM forward_delivery WHERE mail_id=? AND organization_id=?",
      params: [mail, org],
    },
    {
      sql: "UPDATE mail_attachment SET state='deleted' WHERE mail_id=? AND organization_id=?",
      params: [mail, org],
    },
    {
      sql: "DELETE FROM mail_original WHERE mail_id=? AND organization_id=? AND ingestion='inbound'",
      params: [mail, org],
    },
    { sql: "DELETE FROM mail WHERE id=? AND organization_id=?", params: [mail, org] },
  ];
}

/** Security changes cannot be re-applied (the journal holds no credential),
 * so replay invalidates what the restore brought back (ADR 0158). */
function securityReplay(entry: ErasureEntry, now: number): ReplayStatement[] {
  const user = entry.userId!;
  const marker = {
    sql: "UPDATE account_security SET epoch=epoch+1,changed_at=?,factor_replacement_required=1 WHERE user_id=? AND EXISTS(SELECT 1 FROM account_factor WHERE user_id=? AND secret IS NOT NULL)",
    params: [now, user, user],
  };
  const codes = {
    sql: "UPDATE account_factor SET recovery_codes=NULL,pending_recovery_codes=NULL WHERE user_id=?",
    params: [user],
  };
  switch (entry.kind) {
    case "sessions_revoked":
      return [{ sql: "DELETE FROM session WHERE user_id=?", params: [user] }];
    case "password_changed":
      return [
        {
          sql: "UPDATE account SET password=NULL WHERE user_id=? AND provider_id='credential'",
          params: [user],
        },
        { sql: "DELETE FROM session WHERE user_id=?", params: [user] },
      ];
    case "factor_changed":
      return [marker];
    case "recovery_used":
      // The offline code also removed every passkey and security key (ADR 0234).
      return [
        marker,
        codes,
        { sql: "DELETE FROM account_passkey WHERE user_id=?", params: [user] },
      ];
    case "passkey_removed":
      // The removed key must not sign in again; its removal also ended sessions.
      return [
        ...entry.subjects.map((id) => ({
          sql: "DELETE FROM account_passkey WHERE id=? AND user_id=?",
          params: [id, user],
        })),
        {
          sql: "UPDATE account_security SET epoch=epoch+1,changed_at=? WHERE user_id=?",
          params: [now, user],
        },
        { sql: "DELETE FROM session WHERE user_id=?", params: [user] },
      ];
    case "recovery_codes_changed":
      return [codes];
    default:
      return [];
  }
}

export function replayStatements(entry: ErasureEntry, now: number): ReplayStatement[] {
  const org = entry.organizationId!;
  switch (entry.kind) {
    case "mail_deleted":
      return entry.subjects.flatMap((mail) => mailDeletion(org, mail, entry.committedAt));
    case "drive_deleted":
      return entry.subjects.flatMap((item) => driveDeletion(org, item, entry.committedAt));
    case "account_deleted":
      return accountErasureStatements(entry.userId!, entry.subjects, now);
    case "workspace_deleted":
      return workspaceErasureStatements([org], entry.committedAt);
    // The member's own Drive files go with the membership (ADR 0217).
    case "member_removed":
      return memberRemovalStatements(org, entry.userId!, entry.committedAt);
    // Removals and changed roles stay as recorded; a later re-invite or role
    // change was not journalled, so an admin repeats it if needed.
    case "member_role_changed":
      return [
        {
          sql: "UPDATE member SET role=? WHERE organization_id=? AND user_id=?",
          params: [
            entry.subjects.map((role) => role.slice("role-".length)).join(","),
            org,
            entry.userId!,
          ],
        },
      ];
    case "invitation_canceled":
      return [
        {
          sql: "UPDATE invitation SET status='canceled' WHERE organization_id=? AND status='pending' AND id IN (SELECT value FROM json_each(?))",
          params: [org, JSON.stringify(entry.subjects)],
        },
      ];
    case "forward_rule_removed":
      return entry.subjects.map((rule) => ({
        sql: "DELETE FROM forward_rule WHERE id=? AND organization_id=?",
        params: [rule, org],
      }));
    case "mail_filter_removed":
      return entry.subjects.map((filter) => ({
        sql: "DELETE FROM mail_filter WHERE id=? AND organization_id=?",
        params: [filter, org],
      }));
    case "forward_destination_disabled":
      return entry.subjects.map((destination) => ({
        sql: "UPDATE forward_destination SET state='disabled',token_hash=NULL,expires_at=0,revision=revision+1 WHERE id=? AND organization_id=? AND state<>'disabled'",
        params: [destination, org],
      }));
    case "category_deleted":
      return entry.subjects.flatMap((id) => [
        {
          sql: "UPDATE mail SET category_id=NULL,confidence=NULL,classification_model=NULL WHERE organization_id=? AND category_id=?",
          params: [org, id],
        },
        {
          sql: "UPDATE mail SET suggested_category_id=NULL WHERE organization_id=? AND suggested_category_id=?",
          params: [org, id],
        },
        { sql: "DELETE FROM mail_category WHERE id=? AND organization_id=?", params: [id, org] },
      ]);
    // The creation receipt's copied input gets a random erased digest, as
    // offline erasure does without the secret (ADR 0202).
    case "event_deleted":
      return entry.subjects.flatMap((id) => [
        {
          sql: "UPDATE calendar_event_creation SET input='erased-v1:'||lower(hex(randomblob(32))) WHERE organization_id=? AND event_id=? AND input NOT LIKE 'erased-v1:%'",
          params: [org, id],
        },
        // A removed series takes the occurrences edited out of it along.
        {
          sql: "DELETE FROM calendar_event WHERE series_id=? AND organization_id=?",
          params: [id, org],
        },
        { sql: "DELETE FROM calendar_event WHERE id=? AND organization_id=?", params: [id, org] },
      ]);
    // Subjects are the series and the removed occurrence's key. The key joins
    // the restored series' removals unless it is already there.
    case "event_occurrence_removed": {
      const [id, key] = entry.subjects;
      if (!id || !key || !/^[0-9TZ]{8,16}$/.test(key)) return [];
      return [
        {
          sql: "UPDATE calendar_event SET recurrence_exdates=CASE WHEN recurrence_exdates='' THEN ? ELSE recurrence_exdates||','||? END,revision=revision+1 WHERE id=? AND organization_id=? AND recurrence_rule IS NOT NULL AND instr(','||recurrence_exdates||',',','||?||',')=0",
          params: [key, key, id, org, key],
        },
      ];
    }
    // A removed calendar's events return to the default calendar, as when it
    // was removed; its hidden choices and subscription addresses go with it.
    case "calendar_removed":
      return entry.subjects.flatMap((id) => [
        {
          sql: "UPDATE calendar_event SET calendar_id=NULL WHERE calendar_id=? AND organization_id=?",
          params: [id, org],
        },
        {
          sql: "DELETE FROM calendar_hidden WHERE calendar_key=? AND organization_id=?",
          params: [id, org],
        },
        {
          sql: "DELETE FROM calendar_feed WHERE calendar_key=? AND organization_id=?",
          params: [id, org],
        },
        {
          sql: "DELETE FROM calendar WHERE id=? AND organization_id=? AND is_default=0",
          params: [id, org],
        },
      ]);
    // A revoked or replaced subscription address must not work again.
    case "calendar_feed_revoked":
      return entry.subjects.map((id) => ({
        sql: "DELETE FROM calendar_feed WHERE id=? AND organization_id=?",
        params: [id, org],
      }));
    case "notion_disconnected":
      return entry.subjects.flatMap((connection) => [
        {
          sql: "UPDATE notion_mapping SET enabled=0,revision=revision+1,updated_at=? WHERE organization_id=? AND connection_id=? AND enabled=1",
          params: [now, org, connection],
        },
        {
          sql: `UPDATE notion_connection SET ${NOTION_REVOKED} WHERE id=? AND organization_id=? AND state<>'revoked'`,
          params: [now, connection, org],
        },
      ]);
    default:
      return securityReplay(entry, now);
  }
}

/** Outbound work in flight at T may have reached its provider after T, and
 * the restore lost that record. Each becomes unknown for human review rather
 * than runnable again, so nothing is sent or written twice. Existing reason
 * values are reused so current views keep parsing them. */
export function reconcileStatements(now: number): ReplayStatement[] {
  return [
    {
      sql: "UPDATE mail_send_attempt SET state='unknown',reason='lease_expired_sending',lease_until=0,updated_at=?,revision=revision+1 WHERE state='sending'",
      params: [now],
    },
    {
      sql: "UPDATE mail SET delivery_state='uncertain' WHERE delivery_state='sending'",
      params: [],
    },
    {
      sql: "UPDATE forward_delivery SET state='unknown',reason='lease_expired_sending',lease_until=0,updated_at=?,revision=revision+1 WHERE state IN ('classifying','held','pending','processing','retry')",
      params: [now],
    },
    {
      sql: "UPDATE notion_task_attempt SET state='unknown',lease_until=0,updated_at=?,revision=revision+1 WHERE state IN ('preparing','writing')",
      params: [now],
    },
    // An endpoint call due at T would be POSTed again long after the mail
    // arrived, and may have been delivered already; it is shown as skipped.
    {
      sql: "UPDATE automation_call SET state='cancelled',error='restored',lease_until=0,updated_at=? WHERE state IN ('pending','sending')",
      params: [now],
    },
    // Every session and agent token; people sign in again.
    { sql: "UPDATE account_security SET epoch=epoch+1,changed_at=?", params: [now] },
    { sql: "DELETE FROM oauth_access_token", params: [] },
    { sql: "DELETE FROM oauth_refresh_token", params: [] },
    { sql: "DELETE FROM session", params: [] },
    // Devices turned off since the capture would be notified again (ADR 0223);
    // people turn notifications back on after signing in.
    { sql: "DELETE FROM push_subscription", params: [] },
    // Turning an automatic reply off is not journalled, and the markers of
    // replies sent after the capture are gone: a restored "on" would answer
    // people again. Every reply is switched off; people turn theirs back on
    // (ADR 0232). Candidates in flight at the capture are settled.
    {
      sql: "UPDATE mailbox SET auto_reply_enabled=0,auto_reply_revision=auto_reply_revision+1 WHERE auto_reply_enabled=1",
      params: [],
    },
    {
      sql: "UPDATE mail_auto_reply SET state='skipped',reason='skipped_restored' WHERE state='pending'",
      params: [],
    },
  ];
}

/** Counts reconcile would change, for `--dry-run` and the run record. */
export const RECONCILE_CENSUS: ReplayStatement = {
  sql: `SELECT
    (SELECT count(*) FROM mail_send_attempt WHERE state='sending') AS sends,
    (SELECT count(*) FROM forward_delivery WHERE state IN ('classifying','held','pending','processing','retry')) AS forwards,
    (SELECT count(*) FROM notion_task_attempt WHERE state IN ('preparing','writing')) AS notion,
    (SELECT count(*) FROM automation_call WHERE state IN ('pending','sending')) AS endpoint_calls,
    (SELECT count(*) FROM session) AS sessions,
    (SELECT count(*) FROM oauth_access_token) + (SELECT count(*) FROM oauth_refresh_token) AS agent_tokens,
    (SELECT count(*) FROM mailbox WHERE auto_reply_enabled=1) AS auto_replies`,
  params: [],
};
