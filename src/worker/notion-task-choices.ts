import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { createDb } from "./db/client.ts";
import { notionMapping } from "./db/schema/notion.ts";
import {
  assertNotionTaskActor,
  notionAuthority,
  type NotionActor,
  type NotionConnectionPorts,
} from "./notion-connection.ts";
import { findNotionMapping } from "./notion-mapping.ts";
import { notionRead, type NotionAccess } from "./notion-access.ts";
import { NotionProviderError, type NotionChoices } from "./notion-provider.ts";
import { taskConflict, taskMissing } from "./notion-task-journal.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";

const unavailable = () =>
  new HTTPException(503, {
    message: "Notion choices could not be checked. Refresh the destination before continuing.",
  });
export async function notionTaskChoices(
  env: AppBindings,
  actor: NotionActor,
  input: {
    kind: "projects" | "assignees";
    mappingId: string;
    mappingRevision: number;
    cursor?: string;
  },
  ports?: NotionConnectionPorts,
): Promise<NotionChoices> {
  assertLiveService(env);
  await assertNotionTaskActor(env, actor);
  const mapping = await findNotionMapping(env, actor.organizationId);
  if (!mapping || mapping.id !== input.mappingId) throw taskMissing();
  if (!mapping.enabled || mapping.revision !== input.mappingRevision) throw taskConflict();
  let result: NotionChoices, access: NotionAccess | undefined;
  try {
    if (input.kind === "projects" ? !mapping.fields.project : !mapping.fields.assignees) {
      result = { choices: [], nextCursor: null, complete: true };
    } else {
      if (!ports) throw unavailable();
      if (input.kind === "projects") {
        if (!mapping.projectDataSourceId) throw unavailable();
        const sourceId = mapping.projectDataSourceId;
        const source = await notionRead(env, actor, ports, (provider, token) =>
          provider.dataSource(token, sourceId),
        );
        const titles = source.result.properties.filter((property) => property.type === "title");
        if (titles.length !== 1) throw unavailable();
        const page = await notionRead(env, actor, ports, (provider, token) => {
          if (!provider.projectChoices) throw unavailable();
          return provider.projectChoices(token, sourceId, titles[0]!.id, input.cursor);
        });
        access = page.access;
        result = page.result;
      } else {
        const page = await notionRead(env, actor, ports, (provider, token) => {
          if (!provider.peopleChoices) throw unavailable();
          return provider.peopleChoices(token, input.cursor);
        });
        access = page.access;
        result = page.result;
      }
    }
  } catch (error) {
    assertLiveService(env);
    if (error instanceof NotionProviderError) throw unavailable();
    throw error;
  }
  assertLiveService(env);
  const now = Date.now();
  const [current] = await createDb(env.DB)
    .select({ id: notionMapping.id })
    .from(notionMapping)
    .where(
      and(
        eq(notionMapping.id, mapping.id),
        eq(notionMapping.organizationId, actor.organizationId),
        eq(notionMapping.revision, mapping.revision),
        eq(notionMapping.enabled, true),
        notionAuthority(actor, now, false),
        access
          ? sql`EXISTS (SELECT 1 FROM notion_connection nc WHERE nc.id = ${access.connectionId}
        AND nc.organization_id = ${actor.organizationId} AND nc.workspace_id = ${mapping.workspaceId}
        AND nc.state = 'active' AND nc.refresh_state = 'idle' AND nc.token_generation = ${access.generation}
        AND nc.revision = ${access.revision})`
          : sql`1 = 1`,
      ),
    )
    .limit(1);
  assertLiveService(env);
  if (!current) throw taskConflict();
  return result;
}
