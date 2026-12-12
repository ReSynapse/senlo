import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { saveNotionMappingInput } from "../core/contracts/notion.ts";
import { notionMappingSchema } from "../core/contracts/notion-types.ts";
import { createDb } from "./db/client.ts";
import { notionMapping } from "./db/schema/notion.ts";
import {
  assertNotionConnectionActor,
  findNotionConnection,
  notionAuthority,
  notionConflict,
  type NotionActor,
  type NotionConnectionPorts,
} from "./notion-connection.ts";
import { notionDataSource, type NotionAccess } from "./notion-access.ts";
import { NotionProviderError } from "./notion-http.ts";
import { notionMappingFingerprint, validateNotionMapping } from "./notion-provider.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";

const missing = () => new HTTPException(404, { message: "Notion destination is unavailable." });
const invalid = () =>
  new HTTPException(400, {
    message: "Review the destination and choose supported properties for each field.",
  });
const unavailable = () =>
  new HTTPException(503, {
    message: "Notion destination could not be checked. Refresh status before continuing.",
  });

export async function inspectNotionDestination(
  env: AppBindings,
  actor: NotionActor,
  ports: NotionConnectionPorts,
  id: string,
) {
  try {
    return (await notionDataSource(env, actor, ports, id)).source;
  } catch (error) {
    assertLiveService(env);
    if (!(error instanceof NotionProviderError)) throw error;
    if (error.definite && error.reason !== "provider_auth") throw invalid();
    throw unavailable();
  }
}

export async function findNotionMapping(env: AppBindings, organizationId: string) {
  assertLiveService(env);
  const [row] = await createDb(env.DB)
    .select()
    .from(notionMapping)
    .where(eq(notionMapping.organizationId, organizationId))
    .limit(1);
  assertLiveService(env);
  return row ?? null;
}

function liveConnection(
  actor: NotionActor,
  access: Omit<NotionAccess, "accessToken">,
  now: number,
  enabled: boolean,
) {
  return sql`(${notionAuthority(actor, now)} AND EXISTS (
    SELECT 1 FROM notion_connection nc WHERE nc.id = ${access.connectionId}
    AND nc.organization_id = ${actor.organizationId} AND nc.workspace_id = ${access.workspaceId}
    AND ${enabled ? sql`nc.state = 'active' AND nc.refresh_state = 'idle'` : sql`1 = 1`}
    AND nc.token_generation = ${access.generation} AND nc.revision = ${access.revision}))`;
}

/** Save only a currently reviewed schema. Disabling an unchanged mapping never
 * needs provider credentials or a provider request. No mail or task action runs.
 */
export async function saveNotionDestination(
  env: AppBindings,
  actor: NotionActor,
  input: unknown,
  ports?: NotionConnectionPorts,
) {
  assertLiveService(env);
  await assertNotionConnectionActor(env, actor);
  const parsed = saveNotionMappingInput.safeParse(input);
  if (!parsed.success) throw invalid();
  const body = parsed.data,
    db = createDb(env.DB),
    current = await findNotionMapping(env, actor.organizationId),
    connection = await findNotionConnection(db, actor.organizationId);
  if (current && current.id !== body.id) throw missing();
  if (!current && body.revision !== null) throw missing();
  if (current && body.revision !== current.revision) throw notionConflict();
  if (!connection || connection.id !== body.connectionId) throw missing();
  if (
    connection.revision !== body.connectionRevision ||
    !connection.workspaceId ||
    (body.enabled && (connection.state !== "active" || connection.refreshState !== "idle"))
  )
    throw notionConflict();
  let fields = body.fields,
    name: string,
    projectId: string | null,
    fingerprint: string,
    access: Omit<NotionAccess, "accessToken"> = {
      connectionId: connection.id,
      workspaceId: connection.workspaceId,
      revision: connection.revision,
      generation: connection.tokenGeneration,
    };
  if (!body.enabled) {
    if (
      !current ||
      current.connectionId !== connection.id ||
      current.workspaceId !== connection.workspaceId ||
      current.dataSourceId !== body.dataSourceId ||
      JSON.stringify(current.fields) !== JSON.stringify(fields)
    )
      throw invalid();
    name = current.dataSourceName;
    projectId = current.projectDataSourceId;
    fingerprint = current.schemaHash;
  } else {
    if (!ports) throw unavailable();
    try {
      const checked = await notionDataSource(env, actor, ports, body.dataSourceId);
      projectId = validateNotionMapping(checked.source, fields);
      fingerprint = await notionMappingFingerprint(checked.source, fields);
      name = checked.source.name;
      access = checked.access;
      // An OAuth refresh or reconnect changes the revision the user reviewed.
      if (access.connectionId !== body.connectionId || access.revision !== body.connectionRevision)
        throw notionConflict();
      if (projectId) {
        const project = await notionDataSource(env, actor, ports, projectId);
        if (
          project.access.connectionId !== access.connectionId ||
          project.access.generation !== access.generation ||
          project.access.revision !== access.revision
        )
          throw notionConflict();
      }
    } catch (error) {
      assertLiveService(env);
      if (!(error instanceof NotionProviderError)) throw error;
      if (error.definite && error.reason !== "provider_auth") throw invalid();
      throw unavailable();
    }
  }
  fields = { ...fields };
  const now = Date.now(),
    revision = current ? current.revision + 1 : 0;
  let lostReceipt = false;
  assertLiveService(env);
  try {
    if (current) {
      await db
        .update(notionMapping)
        .set({
          connectionId: access.connectionId,
          workspaceId: access.workspaceId,
          dataSourceId: body.dataSourceId,
          dataSourceName: name,
          projectDataSourceId: projectId,
          fields,
          schemaHash: fingerprint,
          enabled: body.enabled,
          revision,
          updatedAt: now,
        })
        .where(
          and(
            eq(notionMapping.id, current.id),
            eq(notionMapping.organizationId, actor.organizationId),
            eq(notionMapping.revision, current.revision),
            liveConnection(actor, access, now, body.enabled),
          ),
        );
    } else {
      await db.run(sql`INSERT INTO notion_mapping
      (id, organization_id, connection_id, workspace_id, data_source_id, data_source_name,
       project_data_source_id, fields, schema_hash, enabled, revision, created_by, created_at, updated_at)
      SELECT ${body.id}, ${actor.organizationId}, ${access.connectionId}, ${access.workspaceId},
       ${body.dataSourceId}, ${name}, ${projectId}, ${JSON.stringify(fields)}, ${fingerprint},
       ${body.enabled ? 1 : 0}, ${revision}, ${actor.userId}, ${now}, ${now}
      WHERE ${liveConnection(actor, access, now, body.enabled)}
      AND NOT EXISTS (SELECT 1 FROM notion_mapping WHERE organization_id = ${actor.organizationId})
      ON CONFLICT DO NOTHING`);
    }
  } catch {
    assertLiveService(env);
    // A lost acknowledgement may follow a committed save. Read the exact
    // revision and reviewed fields; never claim success from an exception.
    lostReceipt = true;
  }
  assertLiveService(env);
  await assertNotionConnectionActor(env, actor);
  const stored = await findNotionMapping(env, actor.organizationId);
  if (
    !stored ||
    stored.id !== body.id ||
    stored.revision !== revision ||
    stored.connectionId !== access.connectionId ||
    stored.workspaceId !== access.workspaceId ||
    stored.dataSourceId !== body.dataSourceId ||
    stored.schemaHash !== fingerprint ||
    stored.enabled !== body.enabled ||
    JSON.stringify(stored.fields) !== JSON.stringify(fields)
  )
    throw lostReceipt ? unavailable() : notionConflict();
  return notionMappingSchema.parse(stored);
}
