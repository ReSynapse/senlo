import { erasureEntry, flushAfterCommit, journalInsert } from "./erasure-journal.ts";
import { and, eq, gt, inArray, sql, type SQLWrapper } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { createDb, type Database } from "./db/client.ts";
import { notionConnection, notionMapping, notionOAuthState } from "./db/schema/notion.ts";
import { member, session, user } from "./db/schema/auth.ts";
import { actorAuthority } from "./mail-send-attempts.ts";
import { assertLiveService } from "./recovery-mode.ts";
import {
  notionConnectionSchema,
  notionMappingSchema,
  notionOAuthNonce,
  type NotionAuthorization,
} from "../core/contracts/notion-types.ts";
import { createNotionCredentialVault } from "./notion-credentials.ts";
import { NotionProviderError } from "./notion-http.ts";
import type { NotionGrant, NotionOAuthProvider } from "./notion-oauth-provider.ts";
import type { NotionProvider } from "./notion-provider.ts";
import type { AppBindings } from "./env.ts";

type Connection = typeof notionConnection.$inferSelect;
type Authorization = typeof notionOAuthState.$inferSelect;
export interface NotionActor {
  organizationId: string;
  userId: string;
  sessionId: string;
}
export interface NotionConnectionPorts {
  provider?: NotionProvider;
  oauth: NotionOAuthProvider;
  vault: ReturnType<typeof createNotionCredentialVault>;
}
const AUTH_TTL = 10 * 60_000,
  EXCHANGE_LEASE = 30_000;
export const notionConflict = () =>
  new HTTPException(409, {
    message: "Notion connection changed. Refresh its status before continuing.",
  });
const missing = () => new HTTPException(404, { message: "Notion authorization is unavailable." });
export function notionAuthority(actor: NotionActor, now: number, admin = true) {
  return sql`(${actorAuthority(actor.organizationId, actor.userId, { admin, verified: true })}
    AND EXISTS (SELECT 1 FROM session s WHERE s.id = ${actor.sessionId} AND s.user_id = ${actor.userId}
    AND s.active_organization_id = ${actor.organizationId} AND s.expires_at > ${now}))`;
}
/** A connection keeps working only while the admin who connected it is still a
 * verified owner/admin of the workspace, as for Google. Without that, the
 * connection reads as reconnect_required and issues no token. `connectedBy`
 * defaults to the notion_connection column; pass an aliased reference
 * (`sql.raw("nc.connected_by")`) inside joins. */
export function notionConnectorAuthority(
  organizationId: string,
  connectedBy: SQLWrapper = notionConnection.connectedBy,
) {
  return sql`(${connectedBy} IS NOT NULL AND EXISTS (SELECT 1 FROM member ca JOIN user cu ON cu.id = ca.user_id
    WHERE ca.organization_id = ${organizationId} AND ca.user_id = ${connectedBy} AND cu.email_verified = 1
    AND (instr(',' || ca.role || ',', ',owner,') > 0 OR instr(',' || ca.role || ',', ',admin,') > 0)))`;
}
async function assertActor(db: Database, actor: NotionActor, now: number, admin = true) {
  const row = await db.get<{ allowed: number }>(
    sql`SELECT CASE WHEN ${notionAuthority(actor, now, admin)} THEN 1 ELSE 0 END AS allowed`,
  );
  if (!row?.allowed) throw missing();
}
export async function assertNotionConnectionActor(env: AppBindings, actor: NotionActor) {
  assertLiveService(env);
  await assertActor(createDb(env.DB), actor, Date.now());
  assertLiveService(env);
}
export async function assertNotionTaskActor(env: AppBindings, actor: NotionActor) {
  assertLiveService(env);
  await assertActor(createDb(env.DB), actor, Date.now(), false);
  assertLiveService(env);
}

async function currentMembership(db: Database, actor: NotionActor) {
  const [row] = await db
    .select({ role: member.role, verified: user.emailVerified })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .innerJoin(session, and(eq(session.userId, user.id), eq(session.id, actor.sessionId)))
    .where(
      and(
        eq(member.organizationId, actor.organizationId),
        eq(member.userId, actor.userId),
        eq(session.activeOrganizationId, actor.organizationId),
        gt(session.expiresAt, new Date()),
      ),
    )
    .limit(1);
  if (!row) throw missing();
  return {
    ...row,
    admin: row.role.split(",").some((role) => role === "owner" || role === "admin"),
  };
}

export async function notionConnectionSettings(
  env: AppBindings,
  actor: NotionActor,
  available: boolean,
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    membership = await currentMembership(db, actor);
  let connection: Connection | null = null;
  let mapping: typeof notionMapping.$inferSelect | null = null;
  let auth: NotionAuthorization | null = null;
  if (membership.verified) {
    assertLiveService(env);
    connection = await findNotionConnection(db, actor.organizationId);
    const [mapped] = await db
      .select()
      .from(notionMapping)
      .where(eq(notionMapping.organizationId, actor.organizationId))
      .limit(1);
    mapping = mapped ?? null;
    if (membership.admin && connection?.activeConnectIntentId) {
      const [owned] = await db
        .select()
        .from(notionOAuthState)
        .where(
          and(
            eq(notionOAuthState.id, connection.activeConnectIntentId),
            eq(notionOAuthState.organizationId, actor.organizationId),
            eq(notionOAuthState.userId, actor.userId),
          ),
        )
        .limit(1);
      if (owned) {
        await expireAuthorization(env, owned, Date.now());
        auth = await publicAuthorization(db, await authorization(db, actor, owned.id));
      }
    }
  }
  let shown = connection ? publicNotionConnection(connection) : null;
  if (connection && shown?.state === "active") {
    const connector = await db.get<{ allowed: number }>(
      sql`SELECT CASE WHEN ${notionConnectorAuthority(actor.organizationId, sql`${connection.connectedBy}`)} THEN 1 ELSE 0 END AS allowed`,
    );
    if (!connector?.allowed) shown = { ...shown, state: "reconnect_required" };
  }
  assertLiveService(env);
  const current = await currentMembership(db, actor);
  assertLiveService(env);
  return {
    available,
    canManage: current.verified && current.admin,
    connection: current.verified && shown ? shown : null,
    mapping: current.verified && mapping ? notionMappingSchema.parse(mapping) : null,
    authorization: current.verified && current.admin ? auth : null,
  };
}

/** Anonymous provider callback may only route a valid current nonce. It never
 * exchanges a code: web/native completion requires the initiating API session. */
export async function notionCallbackContext(env: AppBindings, state: string) {
  assertLiveService(env);
  if (!notionOAuthNonce.safeParse(state).success) throw missing();
  const stateHash = await hash(state),
    db = createDb(env.DB);
  assertLiveService(env);
  const [row] = await db
    .select()
    .from(notionOAuthState)
    .where(
      and(eq(notionOAuthState.stateHash, stateHash), gt(notionOAuthState.expiresAt, Date.now())),
    )
    .limit(1);
  if (!row?.sessionId) throw missing();
  const actor = {
    organizationId: row.organizationId,
    userId: row.userId,
    sessionId: row.sessionId,
  };
  await assertActor(db, actor, Date.now());
  assertLiveService(env);
  const current = await findNotionConnection(db, row.organizationId);
  if (
    !current ||
    current.id !== row.connectionId ||
    current.activeConnectIntentId !== row.id ||
    (row.state === "complete"
      ? current.revision < row.connectionRevision + 1
      : current.revision !== row.connectionRevision)
  )
    throw missing();
  assertLiveService(env);
  return { id: row.id, channel: row.channel };
}
async function hash(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
function nonce() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
export function publicNotionConnection(row: Connection) {
  return notionConnectionSchema.parse({
    id: row.id,
    workspaceId: row.workspaceId,
    workspaceName: row.workspaceName,
    state: row.state,
    revision: row.revision,
    connectedAt: row.connectedAt,
  });
}
export async function findNotionConnection(db: Database, org: string) {
  const [row] = await db
    .select()
    .from(notionConnection)
    .where(eq(notionConnection.organizationId, org))
    .limit(1);
  return row ?? null;
}
async function authorization(db: Database, actor: NotionActor, id: string) {
  const [row] = await db
    .select()
    .from(notionOAuthState)
    .where(
      and(
        eq(notionOAuthState.id, id),
        eq(notionOAuthState.organizationId, actor.organizationId),
        eq(notionOAuthState.userId, actor.userId),
      ),
    )
    .limit(1);
  if (!row) throw missing();
  return row;
}
async function publicAuthorization(db: Database, row: Authorization): Promise<NotionAuthorization> {
  const connection = await findNotionConnection(db, row.organizationId);
  return {
    id: row.id,
    state: row.state,
    revision: row.revision,
    expiresAt: row.expiresAt,
    canRestart: ["pending", "failed", "expired", "unknown"].includes(row.state),
    connection:
      connection?.activeConnectIntentId === row.id ? publicNotionConnection(connection) : null,
  };
}
/** Only transitions expired work. It never exchanges, refreshes or activates. */
async function expireAuthorization(env: AppBindings, row: Authorization, now: number) {
  assertLiveService(env);
  const expiredPending = row.state === "pending" && row.expiresAt <= now;
  const expiredExchange = row.state === "exchanging" && row.leaseUntil <= now;
  if (!expiredPending && !expiredExchange) return;
  await createDb(env.DB)
    .update(notionOAuthState)
    .set({
      state: expiredPending ? "expired" : "unknown",
      reason: "timeout",
      leaseUntil: 0,
      revision: sql`${notionOAuthState.revision} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(notionOAuthState.id, row.id),
        eq(notionOAuthState.organizationId, row.organizationId),
        eq(notionOAuthState.revision, row.revision),
        eq(notionOAuthState.state, row.state),
      ),
    );
}
export async function notionAuthorizationReceipt(
  env: AppBindings,
  actor: NotionActor,
  id: string,
  now = Date.now(),
) {
  assertLiveService(env);
  const db = createDb(env.DB);
  await assertActor(db, actor, now);
  await expireAuthorization(env, await authorization(db, actor, id), now);
  const receipt = await publicAuthorization(db, await authorization(db, actor, id));
  await assertActor(db, actor, Date.now());
  assertLiveService(env);
  return receipt;
}

export async function beginNotionAuthorization(
  env: AppBindings,
  actor: NotionActor,
  input: { id: string; channel: "web" | "native" },
  ports: NotionConnectionPorts,
  now = Date.now(),
) {
  assertLiveService(env);
  const db = createDb(env.DB);
  await assertActor(db, actor, now);
  let connection = await findNotionConnection(db, actor.organizationId);
  if (!connection) {
    assertLiveService(env);
    await db.run(sql`INSERT OR IGNORE INTO notion_connection
      (id,organization_id,state,revision,token_generation,refresh_state,refresh_lease_until,created_at,updated_at)
      SELECT ${crypto.randomUUID()},${actor.organizationId},'connecting',0,0,'idle',0,${now},${now}
      WHERE ${notionAuthority(actor, now)}`);
    connection = await findNotionConnection(db, actor.organizationId);
    if (!connection) throw missing();
  }
  const [existing] = await db
    .select()
    .from(notionOAuthState)
    .where(
      and(
        eq(notionOAuthState.id, input.id),
        eq(notionOAuthState.organizationId, actor.organizationId),
        eq(notionOAuthState.userId, actor.userId),
      ),
    )
    .limit(1);
  if (
    existing &&
    (existing.state !== "pending" ||
      existing.sessionId !== actor.sessionId ||
      existing.connectionId !== connection.id ||
      existing.channel !== input.channel ||
      connection.activeConnectIntentId !== existing.id ||
      connection.revision !== existing.connectionRevision)
  )
    throw notionConflict();
  const state = nonce(),
    stateHash = await hash(state),
    nextRevision = connection.revision + 1;
  assertLiveService(env);
  const insert = sql`INSERT OR IGNORE INTO notion_oauth_state
    (id,organization_id,user_id,session_id,channel,connection_id,connection_revision,state_hash,state,revision,lease_until,expires_at,created_at,updated_at)
    SELECT ${input.id},${actor.organizationId},${actor.userId},${actor.sessionId},${input.channel},${connection.id},${nextRevision},${stateHash},'pending',0,0,${now + AUTH_TTL},${now},${now}
    WHERE ${notionAuthority(actor, now)} AND EXISTS (SELECT 1 FROM notion_connection c WHERE c.id = ${connection.id} AND c.organization_id = ${actor.organizationId} AND c.revision = ${connection.revision})`;
  // Reserve/rotate first. The following connection+mapping batch only adopts
  // this exact nonce and expected revision. An orphan reservation cannot exchange.
  if (existing) {
    await db
      .update(notionOAuthState)
      .set({
        stateHash,
        connectionRevision: nextRevision,
        expiresAt: now + AUTH_TTL,
        revision: sql`${notionOAuthState.revision} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(notionOAuthState.id, input.id),
          eq(notionOAuthState.organizationId, actor.organizationId),
          eq(notionOAuthState.userId, actor.userId),
          eq(notionOAuthState.sessionId, actor.sessionId),
          eq(notionOAuthState.revision, existing.revision),
          eq(notionOAuthState.state, "pending"),
          notionAuthority(actor, now),
        ),
      );
  } else {
    await db.run(insert);
  }
  assertLiveService(env);
  await db.batch([
    db
      .update(notionConnection)
      .set({
        state: "connecting",
        activeConnectIntentId: input.id,
        revision: nextRevision,
        refreshState: "unknown",
        refreshAttemptToken: null,
        refreshLeaseUntil: 0,
        updatedAt: now,
      })
      .where(
        and(
          eq(notionConnection.id, connection.id),
          eq(notionConnection.organizationId, actor.organizationId),
          eq(notionConnection.revision, connection.revision),
          notionAuthority(actor, now),
          sql`EXISTS (SELECT 1 FROM notion_oauth_state a WHERE a.id = ${input.id} AND a.organization_id = ${actor.organizationId} AND a.state_hash = ${stateHash} AND a.connection_revision = ${nextRevision} AND a.state = 'pending')`,
        ),
      ),
    db
      .update(notionMapping)
      .set({ enabled: false, revision: sql`${notionMapping.revision} + 1`, updatedAt: now })
      .where(
        and(
          eq(notionMapping.organizationId, actor.organizationId),
          eq(notionMapping.connectionId, connection.id),
          notionAuthority(actor, now),
          sql`EXISTS (SELECT 1 FROM notion_connection c WHERE c.id = ${connection.id} AND c.organization_id = ${actor.organizationId} AND c.active_connect_intent_id = ${input.id} AND c.revision = ${nextRevision} AND c.state = 'connecting')`,
        ),
      ),
  ]);
  const current = await authorization(db, actor, input.id),
    latest = await findNotionConnection(db, actor.organizationId);
  if (
    current.stateHash !== stateHash ||
    current.state !== "pending" ||
    latest?.activeConnectIntentId !== input.id ||
    latest.revision !== nextRevision
  )
    throw notionConflict();
  await assertActor(db, actor, Date.now());
  assertLiveService(env);
  return { id: input.id, authorizeUrl: ports.oauth.authorizeUrl(state) };
}

async function markExchange(
  env: AppBindings,
  row: Authorization,
  claim: string,
  state: "failed" | "unknown",
  reason: string,
) {
  assertLiveService(env);
  await createDb(env.DB)
    .update(notionOAuthState)
    .set({
      state,
      reason,
      leaseUntil: 0,
      updatedAt: Date.now(),
      revision: sql`${notionOAuthState.revision} + 1`,
    })
    .where(
      and(
        eq(notionOAuthState.id, row.id),
        eq(notionOAuthState.organizationId, row.organizationId),
        eq(notionOAuthState.claimToken, claim),
        eq(notionOAuthState.state, "exchanging"),
      ),
    );
}

export async function completeNotionAuthorization(
  env: AppBindings,
  actor: NotionActor,
  input: { id: string; state: string; code: string },
  ports: NotionConnectionPorts,
  now = Date.now(),
) {
  assertLiveService(env);
  if (!notionOAuthNonce.safeParse(input.state).success) throw missing();
  const db = createDb(env.DB),
    stateHash = await hash(input.state);
  await assertActor(db, actor, now);
  const [row] = await db
    .select()
    .from(notionOAuthState)
    .where(
      and(
        eq(notionOAuthState.id, input.id),
        eq(notionOAuthState.stateHash, stateHash),
        eq(notionOAuthState.organizationId, actor.organizationId),
        eq(notionOAuthState.userId, actor.userId),
        eq(notionOAuthState.sessionId, actor.sessionId),
      ),
    )
    .limit(1);
  if (!row) throw missing();
  await expireAuthorization(env, row, now);
  const current = await authorization(db, actor, row.id);
  if (current.state !== "pending") return notionAuthorizationReceipt(env, actor, row.id, now);
  const connection = await findNotionConnection(db, actor.organizationId);
  if (
    !connection ||
    connection.id !== row.connectionId ||
    connection.activeConnectIntentId !== row.id ||
    connection.revision !== row.connectionRevision ||
    connection.state !== "connecting"
  )
    throw notionConflict();
  const claim = crypto.randomUUID();
  assertLiveService(env);
  const claimed = await db
    .update(notionOAuthState)
    .set({
      state: "exchanging",
      claimToken: claim,
      leaseUntil: now + EXCHANGE_LEASE,
      updatedAt: now,
      revision: sql`${notionOAuthState.revision} + 1`,
    })
    .where(
      and(
        eq(notionOAuthState.id, row.id),
        eq(notionOAuthState.organizationId, actor.organizationId),
        eq(notionOAuthState.stateHash, stateHash),
        eq(notionOAuthState.state, "pending"),
        eq(notionOAuthState.revision, row.revision),
        notionAuthority(actor, now),
        sql`EXISTS (SELECT 1 FROM notion_connection c WHERE c.id = ${connection.id} AND c.organization_id = ${actor.organizationId} AND c.active_connect_intent_id = ${row.id} AND c.revision = ${row.connectionRevision} AND c.state = 'connecting')`,
      ),
    )
    .returning();
  if (!claimed.length) return notionAuthorizationReceipt(env, actor, row.id, now);
  let grant: NotionGrant;
  try {
    assertLiveService(env);
    const dispatchAt = Date.now();
    const dispatch = await db
      .update(notionOAuthState)
      .set({ updatedAt: dispatchAt })
      .where(
        and(
          eq(notionOAuthState.id, row.id),
          eq(notionOAuthState.organizationId, actor.organizationId),
          eq(notionOAuthState.stateHash, stateHash),
          eq(notionOAuthState.state, "exchanging"),
          eq(notionOAuthState.claimToken, claim),
          sql`${notionOAuthState.leaseUntil} > ${dispatchAt}`,
          notionAuthority(actor, dispatchAt),
          sql`EXISTS (SELECT 1 FROM notion_connection c
          WHERE c.id = ${connection.id} AND c.organization_id = ${actor.organizationId}
          AND c.active_connect_intent_id = ${row.id} AND c.revision = ${row.connectionRevision} AND c.state = 'connecting')`,
        ),
      )
      .returning({ id: notionOAuthState.id });
    assertLiveService(env);
    if (!dispatch.length) {
      await markExchange(env, row, claim, "failed", "authority_changed");
      return notionAuthorizationReceipt(env, actor, row.id);
    }
    grant = await ports.oauth.exchange(input.code);
  } catch (error) {
    assertLiveService(env);
    await markExchange(
      env,
      row,
      claim,
      error instanceof NotionProviderError && error.definite ? "failed" : "unknown",
      error instanceof NotionProviderError ? error.reason : "provider_unavailable",
    );
    return notionAuthorizationReceipt(env, actor, row.id);
  }
  assertLiveService(env);
  const generation = connection.tokenGeneration + 1;
  const context = { organizationId: actor.organizationId, connectionId: connection.id, generation };
  try {
    const access = await ports.vault.seal(grant.accessToken, { ...context, kind: "access" });
    const refresh =
      grant.refreshToken === null
        ? null
        : await ports.vault.seal(grant.refreshToken, { ...context, kind: "refresh" });
    const grantHash = await hash(
      JSON.stringify([connection.id, generation, access, refresh, grant.workspaceId, grant.botId]),
    );
    for (let n = 0; n < 2; n++) {
      assertLiveService(env);
      const timestamp = Date.now();
      try {
        await db.batch([
          db
            .update(notionConnection)
            .set({
              state: "active",
              workspaceId: grant.workspaceId,
              workspaceName: grant.workspaceName,
              botId: grant.botId,
              accessCiphertext: access,
              refreshCiphertext: refresh,
              tokenGeneration: generation,
              refreshState: "idle",
              refreshAttemptToken: null,
              refreshLeaseUntil: 0,
              revision: row.connectionRevision + 1,
              connectedBy: actor.userId,
              connectedAt: timestamp,
              updatedAt: timestamp,
            })
            .where(
              and(
                eq(notionConnection.id, connection.id),
                eq(notionConnection.organizationId, actor.organizationId),
                eq(notionConnection.activeConnectIntentId, row.id),
                eq(notionConnection.revision, row.connectionRevision),
                eq(notionConnection.tokenGeneration, connection.tokenGeneration),
                notionAuthority(actor, timestamp),
                sql`EXISTS (SELECT 1 FROM notion_oauth_state a WHERE a.id = ${row.id} AND a.organization_id = ${actor.organizationId} AND a.claim_token = ${claim} AND a.state IN ('exchanging','unknown'))`,
              ),
            ),
          db
            .update(notionOAuthState)
            .set({
              state: "complete",
              grantHash,
              reason: null,
              leaseUntil: 0,
              completedAt: timestamp,
              updatedAt: timestamp,
              revision: sql`${notionOAuthState.revision} + 1`,
            })
            .where(
              and(
                eq(notionOAuthState.id, row.id),
                eq(notionOAuthState.organizationId, actor.organizationId),
                eq(notionOAuthState.claimToken, claim),
                inArray(notionOAuthState.state, ["exchanging", "unknown"]),
                sql`EXISTS (SELECT 1 FROM notion_connection c WHERE c.id = ${connection.id} AND c.organization_id = ${actor.organizationId} AND c.active_connect_intent_id = ${row.id} AND c.revision = ${row.connectionRevision + 1} AND c.token_generation = ${generation} AND c.access_ciphertext = ${access})`,
              ),
            ),
        ]);
      } catch {
        /* Read the durable publication receipt before retrying only SQL. */
      }
      const stored = await authorization(db, actor, row.id);
      if (stored.state === "complete" && stored.grantHash === grantHash)
        return notionAuthorizationReceipt(env, actor, row.id);
      const latest = await findNotionConnection(db, actor.organizationId);
      if (latest?.activeConnectIntentId !== row.id || latest.revision !== row.connectionRevision)
        break;
    }
    await markExchange(env, row, claim, "unknown", "receipt_missing");
  } catch {
    assertLiveService(env);
    await markExchange(env, row, claim, "unknown", "receipt_missing");
  }
  return notionAuthorizationReceipt(env, actor, row.id);
}

export async function disconnectNotion(
  env: AppBindings,
  actor: NotionActor,
  input: { id: string; revision: number },
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    now = Date.now();
  await assertActor(db, actor, now);
  const owned = await findNotionConnection(db, actor.organizationId);
  if (!owned || owned.id !== input.id) throw missing();
  if (owned.revision !== input.revision) throw notionConflict();
  assertLiveService(env);
  const journal = erasureEntry(
    "notion_disconnected",
    { organizationId: actor.organizationId, subjects: [input.id] },
    now,
  );
  const revoked = sql`EXISTS (SELECT 1 FROM notion_connection c WHERE c.id = ${input.id} AND c.organization_id = ${actor.organizationId} AND c.state = 'revoked' AND c.revision = ${input.revision + 1})`;
  await db.batch([
    db
      .update(notionConnection)
      .set({
        state: "revoked",
        activeConnectIntentId: null,
        accessCiphertext: null,
        refreshCiphertext: null,
        tokenGeneration: sql`${notionConnection.tokenGeneration} + 1`,
        refreshState: "idle",
        refreshAttemptToken: null,
        refreshLeaseUntil: 0,
        revision: input.revision + 1,
        updatedAt: now,
      })
      .where(
        and(
          eq(notionConnection.id, input.id),
          eq(notionConnection.organizationId, actor.organizationId),
          eq(notionConnection.revision, input.revision),
          notionAuthority(actor, now),
        ),
      ),
    db
      .update(notionMapping)
      .set({ enabled: false, revision: sql`${notionMapping.revision} + 1`, updatedAt: now })
      .where(
        and(
          eq(notionMapping.organizationId, actor.organizationId),
          eq(notionMapping.connectionId, input.id),
          notionAuthority(actor, now),
          revoked,
        ),
      ),
    // Identifier-only erasure journal row (ADR 0157).
    journalInsert(db, journal, revoked),
  ]);
  await flushAfterCommit(env, [journal]);
  const row = await findNotionConnection(db, actor.organizationId);
  await assertActor(db, actor, Date.now());
  if (!row || row.id !== input.id || row.revision !== input.revision + 1 || row.state !== "revoked")
    throw notionConflict();
  return publicNotionConnection(row);
}
