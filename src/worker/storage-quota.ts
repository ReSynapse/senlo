import { HTTPException } from "hono/http-exception";
import { sql, type SQL } from "drizzle-orm";
import { DAY_MS, formatStorageBytes, SERVICE_POLICY } from "../core/contracts/service-policy.ts";
import type { AppBindings } from "./env.ts";
import { createDb } from "./db/client.ts";

/** Every term is answered from a covering index (migrations 0082, 0084):
 * body bytes come from the `length(CAST(body AS BLOB))` expression index, so
 * keep that expression byte-for-byte. */
const usedStorage = (orgId: string) => sql`(
  (SELECT coalesce(sum(length(CAST(body AS BLOB))),0) FROM mail WHERE organization_id=${orgId})
  + (SELECT coalesce(sum(size),0) FROM mail_attachment WHERE organization_id=${orgId} AND state<>'deleted')
  + (SELECT coalesce(sum(size),0) FROM mail_original WHERE organization_id=${orgId})
  + (SELECT coalesce(sum(size),0) FROM drive_version WHERE organization_id=${orgId})
)`;

const storageExceeded = () =>
  new HTTPException(413, {
    message: `This workspace would exceed its ${formatStorageBytes(SERVICE_POLICY.workspaceStorageBytes)} storage limit. Delete messages or empty Trash to make room.`,
  });

/** Stored content per workspace (ADR 0142): message bodies, live files,
 * retained originals and Drive versions, including reserved uploads. Import journals and derived indexes are not counted. */
export async function workspaceStorage(env: Pick<AppBindings, "DB">, orgId: string) {
  const row = await createDb(env.DB).get<{ used: number }>(
    sql`SELECT ${usedStorage(orgId)} AS used`,
  );
  const usedBytes = row?.used ?? 0,
    quotaBytes = SERVICE_POLICY.workspaceStorageBytes;
  return { usedBytes, quotaBytes };
}

/** Evaluate growth in the mail write itself, so concurrent saves share one
 * budget. Equal/smaller bodies can still be reviewed and sent at capacity.
 * A refusal violates only mail.body's existing NOT NULL constraint; the whole
 * statement/batch rolls back, including agent operation receipts and indexes. */
export function quotaCheckedDraftBody(orgId: string, body: string, previousBytes: SQL = sql`0`) {
  const bytes = new TextEncoder().encode(body).byteLength;
  return sql`CASE WHEN ${bytes} <= ${previousBytes}
    OR ${usedStorage(orgId)} + ${bytes} - ${previousBytes} <= ${SERVICE_POLICY.workspaceStorageBytes}
    THEN ${body} ELSE NULL END`;
}

/** Evaluate a new file's size in the insert that reserves it, so concurrent
 * uploads share one budget: `bytes` while the workspace has room, else NULL,
 * which fails the NOT NULL size column and rolls back the statement or batch.
 * `admitted` is SQL that is true when the request already holds its
 * reservation, so a racing retry still meets its unique-key conflict. */
export function quotaCheckedSize(orgId: string, bytes: number, admitted: SQL = sql`false`) {
  return sql`CASE WHEN ${admitted} OR ${usedStorage(orgId)} + ${bytes} <= ${SERVICE_POLICY.workspaceStorageBytes}
    THEN ${bytes} ELSE NULL END`;
}

/** Translate only the known atomic admission refusal of `column` (a
 * `table.column` filled by `quotaCheckedDraftBody` or `quotaCheckedSize`).
 * Unknown transport/SQL failures retain their original outcome and must not
 * become a definite 413. */
export function quotaRefusal(error: unknown, column: string) {
  const pattern = new RegExp(
    `^(?:D1_ERROR: )?NOT NULL constraint failed: ${column.replace(".", "\\.")}(?:: SQLITE_CONSTRAINT(?: \\(extended: SQLITE_CONSTRAINT_NOTNULL\\))?)?$`,
  );
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    if (pattern.test(current.message)) return storageExceeded();
    seen.add(current);
    current = current.cause;
  }
  return null;
}
export const draftQuotaError = (error: unknown) => quotaRefusal(error, "mail.body");

export async function storageAvailable(
  env: Pick<AppBindings, "DB">,
  orgId: string,
  incomingBytes: number,
) {
  const { usedBytes, quotaBytes } = await workspaceStorage(env, orgId);
  return usedBytes + incomingBytes <= quotaBytes;
}

/** Refuses new stored content once the workspace would exceed its quota.
 * Sending, reading, moving and deleting mail stay available. */
export async function assertStorageAvailable(
  env: Pick<AppBindings, "DB">,
  orgId: string,
  incomingBytes: number,
) {
  if (!(await storageAvailable(env, orgId, incomingBytes)))
    // A definite 4xx: clients must not treat a full workspace as an unconfirmed upload.
    throw storageExceeded();
}

const MIB = 1024 ** 2;
/** Incoming mail one recipient workspace admits per rolling 24 hours (ADR 0197).
 * A sender is its From or envelope address; a sender domain is either domain.
 * Bytes are stored bytes: body, retained original and decoded files. */
export const INBOUND_LIMITS = Object.freeze({
  senderMessages: 500,
  senderBytes: 256 * MIB,
  domainBytes: 512 * MIB,
  workspaceMessages: 2000,
  workspaceBytes: 1024 * MIB,
});

/** What one incoming message adds to workspace storage: its body text, the
 * retained original and every decoded file (ADR 0197). Admission charges all
 * three, not only the raw size. */
export function inboundStoredBytes(
  raw: Uint8Array,
  body: string,
  files: readonly { content: ArrayBuffer | Uint8Array | string }[],
) {
  const encoder = new TextEncoder();
  let bytes = raw.byteLength + encoder.encode(body).byteLength;
  for (const file of files)
    bytes +=
      typeof file.content === "string"
        ? encoder.encode(file.content).byteLength
        : file.content.byteLength;
  return bytes;
}

export type InboundRefusal = "sender_limit" | "workspace_limit" | "full";

const addressKey = (value: string | null | undefined) => {
  const address = value?.trim().toLowerCase() ?? "";
  return address.includes("@") ? address : null;
};

/** Refuses an incoming message before anything is stored: the sender's or the
 * workspace's rolling-day limits, then the storage quota (ADR 0142, 0197).
 * The window scan reads only this workspace's inbound mail of the last 24 hours
 * through `mail_org_date`, plus indexed size lookups per message. */
export async function inboundRefusal(
  env: Pick<AppBindings, "DB">,
  orgId: string,
  sender: { from: string; envelopeFrom: string | null },
  incomingBytes: number,
  now = Date.now(),
): Promise<InboundRefusal | null> {
  const from = addressKey(sender.from),
    envelope = addressKey(sender.envelopeFrom);
  const domain = (address: string | null) =>
    address ? address.slice(address.lastIndexOf("@") + 1) : null;
  const row = await env.DB.prepare(
    `SELECT count(*) AS messages, coalesce(sum(bytes), 0) AS bytes,
       coalesce(sum(sender_match), 0) AS sender_messages,
       coalesce(sum(sender_match * bytes), 0) AS sender_bytes,
       coalesce(sum(domain_match * bytes), 0) AS domain_bytes
     FROM (
       SELECT length(CAST(m.body AS BLOB))
           + coalesce((SELECT o.size FROM mail_original o WHERE o.mail_id = m.id), 0)
           + coalesce((SELECT sum(a.size) FROM mail_attachment a WHERE a.mail_id = m.id AND a.state <> 'deleted'), 0) AS bytes,
         (lower(m.sender) IN (?3, ?4) OR lower(m.envelope_from) IN (?3, ?4)) AS sender_match,
         (lower(substr(m.sender, instr(m.sender, '@') + 1)) IN (?5, ?6)
           OR lower(substr(m.envelope_from, instr(m.envelope_from, '@') + 1)) IN (?5, ?6)) AS domain_match
       FROM mail m
       WHERE m.organization_id = ?1 AND m.received_at >= ?2 AND m.source = 'inbound'
       LIMIT ?7
     )`,
  )
    .bind(
      orgId,
      new Date(now - DAY_MS).toISOString(),
      from,
      envelope,
      domain(from),
      domain(envelope),
      INBOUND_LIMITS.workspaceMessages + 1,
    )
    .first<{
      messages: number;
      bytes: number;
      sender_messages: number;
      sender_bytes: number;
      domain_bytes: number;
    }>();
  const used = row ?? {
    messages: 0,
    bytes: 0,
    sender_messages: 0,
    sender_bytes: 0,
    domain_bytes: 0,
  };
  if (
    used.sender_messages + 1 > INBOUND_LIMITS.senderMessages ||
    used.sender_bytes + incomingBytes > INBOUND_LIMITS.senderBytes ||
    used.domain_bytes + incomingBytes > INBOUND_LIMITS.domainBytes
  )
    return "sender_limit";
  if (
    used.messages + 1 > INBOUND_LIMITS.workspaceMessages ||
    used.bytes + incomingBytes > INBOUND_LIMITS.workspaceBytes
  )
    return "workspace_limit";
  return (await storageAvailable(env, orgId, incomingBytes)) ? null : "full";
}
