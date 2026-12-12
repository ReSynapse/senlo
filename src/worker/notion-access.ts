import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { createDb } from "./db/client.ts";
import { notionConnection } from "./db/schema/notion.ts";
import {
  assertNotionTaskActor,
  assertNotionConnectionActor,
  findNotionConnection,
  notionAuthority,
  notionConnectorAuthority,
  type NotionActor,
  type NotionConnectionPorts,
} from "./notion-connection.ts";
import { NotionProviderError } from "./notion-http.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";
import type { NotionProvider } from "./notion-provider.ts";

export interface NotionAccess {
  connectionId: string;
  workspaceId: string;
  generation: number;
  revision: number;
  accessToken: string;
}
const unavailable = () =>
  new HTTPException(503, {
    message: "Notion credentials are unavailable. Refresh status or reconnect the workspace.",
  });
const REFRESH_LEASE = 30_000;

async function currentAccess(
  env: AppBindings,
  actor: NotionActor,
  access: NotionAccess,
  admin: boolean,
) {
  assertLiveService(env);
  const now = Date.now();
  const row = await createDb(env.DB)
    .select({ id: notionConnection.id })
    .from(notionConnection)
    .where(
      and(
        eq(notionConnection.id, access.connectionId),
        eq(notionConnection.organizationId, actor.organizationId),
        eq(notionConnection.workspaceId, access.workspaceId),
        eq(notionConnection.state, "active"),
        eq(notionConnection.refreshState, "idle"),
        eq(notionConnection.tokenGeneration, access.generation),
        eq(notionConnection.revision, access.revision),
        notionAuthority(actor, now, admin),
        notionConnectorAuthority(actor.organizationId),
      ),
    )
    .limit(1);
  assertLiveService(env);
  if (!row.length) throw unavailable();
}

/** Only this read may be repeated after a confirmed 401 and one token rotation.
 * Task creation deliberately has no retry path through this helper.
 */
export async function notionRead<T>(
  env: AppBindings,
  actor: NotionActor,
  ports: NotionConnectionPorts,
  read: (provider: Omit<NotionProvider, "createTask">, token: string) => Promise<T>,
  options: { admin?: boolean; signal?: AbortSignal } = {},
) {
  assertLiveService(env);
  const admin = options.admin ?? false;
  if (admin) await assertNotionConnectionActor(env, actor);
  else await assertNotionTaskActor(env, actor);
  if (!ports.provider) throw unavailable();
  // Do not pass a write capability to read-only preflight callbacks. Each
  // callback performs one bounded read; dispatch uses its separate journal.
  const { createTask: _create, ...provider } = ports.provider;
  let access = await notionAccess(env, actor, ports);
  for (let attempt = 0; attempt < 2; attempt++) {
    await currentAccess(env, actor, access, admin);
    options.signal?.throwIfAborted();
    let result;
    try {
      result = await read(provider, access.accessToken);
    } catch (error) {
      assertLiveService(env);
      await currentAccess(env, actor, access, admin);
      if (
        !(error instanceof NotionProviderError) ||
        error.reason !== "provider_auth" ||
        !error.definite
      )
        throw error;
      if (attempt) {
        await requireNotionReconnect(
          env,
          access.connectionId,
          actor.organizationId,
          access.generation,
        );
        throw unavailable();
      }
      options.signal?.throwIfAborted();
      access = await refreshNotionAccess(env, actor, access, ports);
      continue;
    }
    await currentAccess(env, actor, access, admin);
    return { access, result };
  }
  throw unavailable();
}

export async function notionDataSource(
  env: AppBindings,
  actor: NotionActor,
  ports: NotionConnectionPorts,
  dataSourceId: string,
  options: { admin?: boolean; signal?: AbortSignal } = {},
) {
  const checked = await notionRead(
    env,
    actor,
    ports,
    (provider, token) => provider.dataSource(token, dataSourceId, options.signal),
    { admin: true, ...options },
  );
  return { access: checked.access, source: checked.result };
}

export async function notionAccess(
  env: AppBindings,
  actor: NotionActor,
  ports: NotionConnectionPorts,
  expectedId?: string,
): Promise<NotionAccess> {
  assertLiveService(env);
  await assertNotionTaskActor(env, actor);
  const db = createDb(env.DB),
    row = await findNotionConnection(db, actor.organizationId);
  if (
    !row ||
    (expectedId && row.id !== expectedId) ||
    row.state !== "active" ||
    !row.workspaceId ||
    !row.accessCiphertext
  )
    throw unavailable();
  if (row.refreshState !== "idle") {
    if (row.refreshState === "refreshing" && row.refreshLeaseUntil <= Date.now()) {
      assertLiveService(env);
      await db
        .update(notionConnection)
        .set({
          state: "reconnect_required",
          refreshState: "unknown",
          refreshLeaseUntil: 0,
          revision: sql`${notionConnection.revision} + 1`,
          updatedAt: Date.now(),
        })
        .where(
          and(
            eq(notionConnection.id, row.id),
            eq(notionConnection.organizationId, actor.organizationId),
            eq(notionConnection.state, "active"),
            eq(notionConnection.refreshState, "refreshing"),
            eq(notionConnection.tokenGeneration, row.tokenGeneration),
            eq(notionConnection.revision, row.revision),
            sql`${notionConnection.refreshLeaseUntil} <= ${Date.now()}`,
          ),
        );
    }
    throw unavailable();
  }
  let token: string;
  try {
    token = await ports.vault.open(row.accessCiphertext, {
      organizationId: actor.organizationId,
      connectionId: row.id,
      generation: row.tokenGeneration,
      kind: "access",
    });
  } catch {
    assertLiveService(env);
    await requireNotionReconnect(env, row.id, actor.organizationId, row.tokenGeneration);
    throw unavailable();
  }
  assertLiveService(env);
  const access = {
    connectionId: row.id,
    workspaceId: row.workspaceId,
    generation: row.tokenGeneration,
    revision: row.revision,
    accessToken: token,
  };
  // One final SQL predicate checks both current actor authority and the exact
  // connection generation after asynchronous decryption.
  await currentAccess(env, actor, access, false);
  return access;
}
export async function requireNotionReconnect(
  env: AppBindings,
  connectionId: string,
  org: string,
  generation: number,
) {
  assertLiveService(env);
  await createDb(env.DB)
    .update(notionConnection)
    .set({
      state: "reconnect_required",
      revision: sql`${notionConnection.revision} + 1`,
      updatedAt: Date.now(),
    })
    .where(
      and(
        eq(notionConnection.id, connectionId),
        eq(notionConnection.organizationId, org),
        eq(notionConnection.state, "active"),
        eq(notionConnection.refreshState, "idle"),
        eq(notionConnection.tokenGeneration, generation),
      ),
    );
}

/** A read-only API 401 may request one leased rotation. Lost/ambiguous replies
 * lock the connection; this function never reuses that refresh token or retries
 * the provider. A changed generation is read, not refreshed again.
 */
export async function refreshNotionAccess(
  env: AppBindings,
  actor: NotionActor,
  expected: NotionAccess,
  ports: NotionConnectionPorts,
): Promise<NotionAccess> {
  assertLiveService(env);
  await assertNotionTaskActor(env, actor);
  const db = createDb(env.DB),
    row = await findNotionConnection(db, actor.organizationId);
  if (
    !row ||
    row.id !== expected.connectionId ||
    row.workspaceId !== expected.workspaceId ||
    row.state !== "active"
  )
    throw unavailable();
  if (row.tokenGeneration !== expected.generation) return notionAccess(env, actor, ports, row.id);
  if (row.refreshState !== "idle" || !row.refreshCiphertext) {
    if (row.refreshState === "idle")
      await requireNotionReconnect(env, row.id, actor.organizationId, row.tokenGeneration);
    throw unavailable();
  }
  let refreshToken: string;
  try {
    refreshToken = await ports.vault.open(row.refreshCiphertext, {
      organizationId: actor.organizationId,
      connectionId: row.id,
      generation: row.tokenGeneration,
      kind: "refresh",
    });
  } catch {
    assertLiveService(env);
    await requireNotionReconnect(env, row.id, actor.organizationId, row.tokenGeneration);
    throw unavailable();
  }
  const claim = crypto.randomUUID(),
    now = Date.now(),
    claimRevision = row.revision + 1;
  assertLiveService(env);
  const owned = await db
    .update(notionConnection)
    .set({
      refreshState: "refreshing",
      refreshAttemptToken: claim,
      refreshLeaseUntil: now + REFRESH_LEASE,
      revision: claimRevision,
      updatedAt: now,
    })
    .where(
      and(
        eq(notionConnection.id, row.id),
        eq(notionConnection.organizationId, actor.organizationId),
        eq(notionConnection.state, "active"),
        eq(notionConnection.refreshState, "idle"),
        eq(notionConnection.tokenGeneration, row.tokenGeneration),
        eq(notionConnection.revision, row.revision),
        notionAuthority(actor, now, false),
        notionConnectorAuthority(actor.organizationId),
      ),
    )
    .returning({ id: notionConnection.id });
  if (!owned.length) return notionAccess(env, actor, ports, row.id);
  const unknown = async () => {
    assertLiveService(env);
    await db
      .update(notionConnection)
      .set({
        state: "reconnect_required",
        refreshState: "unknown",
        refreshLeaseUntil: 0,
        revision: sql`${notionConnection.revision} + 1`,
        updatedAt: Date.now(),
      })
      .where(
        and(
          eq(notionConnection.id, row.id),
          eq(notionConnection.organizationId, actor.organizationId),
          eq(notionConnection.state, "active"),
          eq(notionConnection.refreshState, "refreshing"),
          eq(notionConnection.refreshAttemptToken, claim),
          eq(notionConnection.tokenGeneration, row.tokenGeneration),
        ),
      );
  };
  try {
    const dispatchAt = Date.now();
    assertLiveService(env);
    const dispatch = await db
      .update(notionConnection)
      .set({ updatedAt: dispatchAt })
      .where(
        and(
          eq(notionConnection.id, row.id),
          eq(notionConnection.organizationId, actor.organizationId),
          eq(notionConnection.state, "active"),
          eq(notionConnection.refreshState, "refreshing"),
          eq(notionConnection.refreshAttemptToken, claim),
          eq(notionConnection.tokenGeneration, row.tokenGeneration),
          eq(notionConnection.revision, claimRevision),
          sql`${notionConnection.refreshLeaseUntil} > ${dispatchAt}`,
          notionAuthority(actor, dispatchAt, false),
        ),
      )
      .returning({ id: notionConnection.id });
    assertLiveService(env);
    if (!dispatch.length) {
      await unknown();
      throw unavailable();
    }
    const grant = await ports.oauth.refresh(refreshToken);
    assertLiveService(env);
    if (grant.workspaceId !== row.workspaceId) {
      await unknown();
      throw unavailable();
    }
    const generation = row.tokenGeneration + 1,
      context = { organizationId: actor.organizationId, connectionId: row.id, generation };
    const access = await ports.vault.seal(grant.accessToken, { ...context, kind: "access" });
    const refresh =
      grant.refreshToken === null
        ? null
        : await ports.vault.seal(grant.refreshToken, { ...context, kind: "refresh" });
    for (let n = 0; n < 2; n++) {
      assertLiveService(env);
      try {
        // Positive rotation evidence belongs to the still-owned connection,
        // even if the requesting member was revoked after dispatch. No new
        // external operation occurs here; plaintext return rechecks the actor.
        await db
          .update(notionConnection)
          .set({
            accessCiphertext: access,
            refreshCiphertext: refresh,
            botId: grant.botId,
            workspaceName: grant.workspaceName,
            tokenGeneration: generation,
            refreshState: "idle",
            refreshLeaseUntil: 0,
            revision: claimRevision + 1,
            updatedAt: Date.now(),
          })
          .where(
            and(
              eq(notionConnection.id, row.id),
              eq(notionConnection.organizationId, actor.organizationId),
              eq(notionConnection.state, "active"),
              eq(notionConnection.refreshState, "refreshing"),
              eq(notionConnection.refreshAttemptToken, claim),
              eq(notionConnection.tokenGeneration, row.tokenGeneration),
              eq(notionConnection.revision, claimRevision),
            ),
          );
      } catch {
        /* Reconcile a committed SQL receipt before retrying SQL only. */
      }
      const stored = await findNotionConnection(db, actor.organizationId);
      if (
        stored?.id === row.id &&
        stored.tokenGeneration === generation &&
        stored.accessCiphertext === access &&
        stored.refreshCiphertext === refresh &&
        stored.refreshState === "idle"
      )
        return notionAccess(env, actor, ports, row.id);
      if (
        !stored ||
        stored.id !== row.id ||
        stored.state !== "active" ||
        stored.refreshAttemptToken !== claim ||
        stored.tokenGeneration !== row.tokenGeneration
      )
        break;
    }
    await unknown();
    throw unavailable();
  } catch {
    assertLiveService(env);
    await unknown();
    throw unavailable();
  }
}
