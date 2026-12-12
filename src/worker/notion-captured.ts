/** Explicit local-development provider simulation. Never contacts Notion. */
import { workspaceObject } from "./object-encryption.ts";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  notionTaskSnapshotSchema,
  notionFieldMappingSchema,
  notionId,
} from "../core/contracts/notion-types.ts";
import { createDb } from "./db/client.ts";
import { capturedNotionOutcomeSchema as outcomeSchema } from "../core/contracts/notion-captured.ts";
import {
  assertNotionConnectionActor,
  findNotionConnection,
  notionAuthority,
  type NotionActor,
  type NotionConnectionPorts,
} from "./notion-connection.ts";
import { createNotionCredentialVault } from "./notion-credentials.ts";
import {
  buildNotionTaskRequest,
  NotionProviderError,
  type NotionDataSource,
} from "./notion-provider.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";

export const capturedNotionMode = (env: AppBindings) =>
  env.APP_ENV === "development" && env.NOTION_PROVIDER_MODE === "captured";
const KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, n) => n + 1)));
const pageSchema = z.object({
  id: notionId,
  payload: z.object({
    snapshot: notionTaskSnapshotSchema,
    fields: notionFieldMappingSchema,
    schemaHash: z.string().regex(/^[a-f0-9]{64}$/),
  }),
});
const missing = () => new HTTPException(404, { message: "Not found." });
function live(env: AppBindings) {
  assertLiveService(env);
  if (!capturedNotionMode(env)) throw missing();
  if (!env.MAIL_FILES)
    throw new HTTPException(503, { message: "Captured Notion storage is unavailable." });
  return env.MAIL_FILES;
}
async function stableId(org: string, role: string) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`senlo-captured-notion-v1:${org}:${role}`),
    ),
  ).slice(0, 16);
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  return notionId.parse([...bytes].map((value) => value.toString(16).padStart(2, "0")).join(""));
}
async function ids(org: string) {
  const [workspace, tasks, projects, projectA, projectB, personA, personB] = await Promise.all(
    ["workspace", "tasks", "projects", "project-a", "project-b", "person-a", "person-b"].map(
      (role) => stableId(org, role),
    ),
  );
  return {
    workspace: workspace!,
    tasks: tasks!,
    projects: projects!,
    projectA: projectA!,
    projectB: projectB!,
    personA: personA!,
    personB: personB!,
  };
}
const prefix = (org: string) => `dev/notion-captured/v1/${encodeURIComponent(org)}/`;
function token(kind: "access" | "refresh", org: string) {
  return `captured-${kind}:${btoa(org)}:${crypto.randomUUID()}`;
}
function owner(value: string, kind: "access" | "refresh") {
  const parts = value.split(":");
  if (parts.length !== 3 || parts[0] !== `captured-${kind}`)
    throw new NotionProviderError("provider_auth", true);
  try {
    const org = atob(parts[1]!);
    if (!org || org.length > 128) throw new Error();
    return org;
  } catch {
    throw new NotionProviderError("provider_auth", true);
  }
}
async function readJson(env: AppBindings, key: string) {
  const object = await live(env).get(key);
  assertLiveService(env);
  if (!object) return null;
  if (object.size > 64 * 1024) throw new Error("Captured object exceeds its bound.");
  const bytes = await object.arrayBuffer();
  assertLiveService(env);
  if (bytes.byteLength > 64 * 1024) throw new Error("Captured object exceeds its bound.");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}
async function pages(env: AppBindings, org: string, bound = 100) {
  const result: z.output<typeof pageSchema>[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let n = 0; n < 20; n++) {
    const batch = await live(env).list({
      prefix: prefix(org) + "pages/",
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    assertLiveService(env);
    for (const object of batch.objects) {
      if (result.length === bound) return { pages: result, complete: false };
      result.push(pageSchema.parse(await readJson(env, object.key)));
    }
    if (!batch.truncated) return { pages: result, complete: true };
    if (!batch.cursor || seen.has(batch.cursor)) return { pages: result, complete: false };
    seen.add(batch.cursor);
    cursor = batch.cursor;
  }
  return { pages: result, complete: false };
}
export function capturedNotionPorts(env: AppBindings): NotionConnectionPorts {
  live(env);
  const vault = createNotionCredentialVault(env, KEY);
  async function identity(access: string) {
    live(env);
    const org = owner(access, "access");
    const group = await ids(org);
    live(env);
    return { org, ...group };
  }
  const property = (
    id: string,
    name: string,
    type: NotionDataSource["properties"][number]["type"],
    relatedDataSourceId: string | null = null,
  ) => ({ id, name, type, relatedDataSourceId });
  return {
    vault,
    oauth: {
      authorizeUrl: () => {
        live(env);
        throw new HTTPException(409, {
          message: "Captured preview uses its local fixture account, not OAuth.",
        });
      },
      exchange: async () => {
        live(env);
        throw new NotionProviderError("provider_auth", true);
      },
      refresh: async (refresh) => {
        live(env);
        const org = owner(refresh, "refresh"),
          group = await ids(org);
        assertLiveService(env);
        return {
          workspaceId: group.workspace,
          workspaceName: "Captured ReSynapse workspace",
          botId: group.personA,
          accessToken: token("access", org),
          refreshToken: token("refresh", org),
        };
      },
    },
    provider: {
      dataSources: async (access, query = "", cursor) => {
        const group = await identity(access);
        if (cursor) throw new NotionProviderError("provider_refused", true);
        return {
          choices: [
            { id: group.tasks, name: "ReSynapse tasks" },
            { id: group.projects, name: "ReSynapse projects" },
          ].filter((source) => source.name.toLowerCase().includes(query.toLowerCase())),
          nextCursor: null,
          complete: true,
        };
      },
      dataSource: async (access, sourceId) => {
        const group = await identity(access);
        if (sourceId === group.projects)
          return {
            id: sourceId,
            name: "ReSynapse projects",
            properties: [property("title", "Name", "title")],
          };
        if (sourceId !== group.tasks) throw new NotionProviderError("provider_refused", true);
        return {
          id: sourceId,
          name: "ReSynapse tasks",
          properties: [
            property("title", "Name", "title"),
            property("project", "Project", "relation", group.projects),
            property("people", "Assignees", "people"),
            property("due", "Due date", "date"),
            property("source", "Source", "url"),
            property("reference", "Recovery reference", "rich_text"),
          ],
        };
      },
      projectChoices: async (access, sourceId) => {
        const group = await identity(access);
        if (sourceId !== group.projects) throw new NotionProviderError("provider_refused", true);
        return {
          choices: [
            { id: group.projectA, name: "Client work" },
            { id: group.projectB, name: "Operations" },
          ],
          nextCursor: null,
          complete: true,
        };
      },
      peopleChoices: async (access) => {
        const group = await identity(access);
        return {
          choices: [
            { id: group.personA, name: "Alex Preview" },
            { id: group.personB, name: "Sam Preview" },
          ],
          nextCursor: null,
          complete: true,
        };
      },
      project: async (access, projectId, sourceId) => {
        const group = await identity(access);
        if (sourceId !== group.projects || ![group.projectA, group.projectB].includes(projectId))
          throw new NotionProviderError("provider_refused", true);
        return { id: projectId, name: projectId === group.projectA ? "Client work" : "Operations" };
      },
      person: async (access, personId) => {
        const group = await identity(access);
        if (![group.personA, group.personB].includes(personId))
          throw new NotionProviderError("provider_refused", true);
        return { id: personId, name: personId === group.personA ? "Alex Preview" : "Sam Preview" };
      },
      createTask: async (access, input) => {
        const group = await identity(access),
          payload = structuredClone(input);
        buildNotionTaskRequest(payload);
        if (
          payload.snapshot.workspaceId !== group.workspace ||
          payload.snapshot.dataSourceId !== group.tasks
        )
          throw new NotionProviderError("provider_refused", true);
        const key = prefix(group.org) + "next.json",
          raw = await readJson(env, key),
          outcome = raw ? outcomeSchema.parse(raw) : "accept";
        await live(env).delete(key);
        assertLiveService(env);
        if (outcome === "refuse") throw new NotionProviderError("provider_refused", true);
        if (outcome === "unknown") throw new NotionProviderError("provider_unavailable", false);
        const pageId = crypto.randomUUID();
        await live(env).put(
          prefix(group.org) + `pages/${pageId}.json`,
          JSON.stringify({ id: pageId, payload }),
          {
            httpMetadata: { contentType: "application/json" },
            customMetadata: workspaceObject(group.org),
          },
        );
        assertLiveService(env);
        if (outcome === "duplicate_unknown") {
          const duplicate = crypto.randomUUID();
          await live(env).put(
            prefix(group.org) + `pages/${duplicate}.json`,
            JSON.stringify({ id: duplicate, payload }),
            { customMetadata: workspaceObject(group.org) },
          );
          assertLiveService(env);
        }
        if (outcome !== "accept") throw new NotionProviderError("provider_unavailable", false);
        return { pageId };
      },
      findTask: async (access, payload) => {
        const group = await identity(access);
        if (
          payload.snapshot.workspaceId !== group.workspace ||
          payload.snapshot.dataSourceId !== group.tasks
        )
          throw new NotionProviderError("provider_refused", true);
        const listed = await pages(env, group.org, 1000),
          matches = listed.pages.filter(
            (page) =>
              page.payload.snapshot.dataSourceId === payload.snapshot.dataSourceId &&
              page.payload.snapshot.reference === payload.snapshot.reference &&
              page.payload.snapshot.sourceUrl === payload.snapshot.sourceUrl,
          );
        return {
          pageIds: matches.slice(0, 2).map((page) => page.id),
          complete: listed.complete && matches.length <= 1,
        };
      },
    },
  };
}

export async function seedCapturedNotion(env: AppBindings, actor: NotionActor) {
  live(env);
  await assertNotionConnectionActor(env, actor);
  const db = createDb(env.DB),
    group = await ids(actor.organizationId),
    existing = await findNotionConnection(db, actor.organizationId);
  if (existing) {
    if (existing.workspaceId !== group.workspace || existing.state !== "active")
      throw new HTTPException(409, {
        message: "Use a fresh local workspace for the captured preview.",
      });
    return group;
  }
  const connectionId = crypto.randomUUID(),
    vault = capturedNotionPorts(env).vault,
    context = { organizationId: actor.organizationId, connectionId, generation: 1 };
  const access = await vault.seal(token("access", actor.organizationId), {
      ...context,
      kind: "access",
    }),
    refresh = await vault.seal(token("refresh", actor.organizationId), {
      ...context,
      kind: "refresh",
    }),
    now = Date.now();
  live(env);
  await db.run(sql`INSERT INTO notion_connection (id, organization_id, state, revision, workspace_id, workspace_name, bot_id,
    access_ciphertext, refresh_ciphertext, token_generation, refresh_state, refresh_lease_until, connected_by, connected_at, created_at, updated_at)
    SELECT ${connectionId}, ${actor.organizationId}, 'active', 0, ${group.workspace}, 'Captured ReSynapse workspace', ${group.personA},
      ${access}, ${refresh}, 1, 'idle', 0, ${actor.userId}, ${now}, ${now}, ${now}
    WHERE ${notionAuthority(actor, now)} ON CONFLICT DO NOTHING`);
  await assertNotionConnectionActor(env, actor);
  const current = await findNotionConnection(db, actor.organizationId);
  if (current?.workspaceId !== group.workspace || current.state !== "active")
    throw new HTTPException(409, { message: "Captured preview changed. Refresh status." });
  return group;
}
export async function capturedNotionOutcome(
  env: AppBindings,
  actor: NotionActor,
  outcome: z.output<typeof outcomeSchema>,
) {
  live(env);
  await assertNotionConnectionActor(env, actor);
  await live(env).put(
    prefix(actor.organizationId) + "next.json",
    JSON.stringify(outcomeSchema.parse(outcome)),
    { customMetadata: workspaceObject(actor.organizationId) },
  );
  assertLiveService(env);
}
export async function capturedNotionAudit(env: AppBindings, actor: NotionActor) {
  live(env);
  await assertNotionConnectionActor(env, actor);
  const result = await pages(env, actor.organizationId);
  await assertNotionConnectionActor(env, actor);
  return {
    pages: result.pages.map((page) => ({
      pageId: page.id,
      snapshot: page.payload.snapshot,
      fields: page.payload.fields,
    })),
    complete: result.complete,
  };
}
