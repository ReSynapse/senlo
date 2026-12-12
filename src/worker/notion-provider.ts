import { z } from "zod";
import {
  notionFieldMappingSchema,
  notionId,
  notionPropertySchema,
  notionTaskSnapshotSchema,
  type NotionFieldMapping,
} from "../core/contracts/notion-types.ts";
import { validNotionToken } from "./notion-credentials.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";
import type { NotionStoredTaskPayload } from "./notion-types.ts";

import {
  createNotionHttp,
  NotionProviderError,
  type NotionProviderReason,
  type NotionHttpOptions,
} from "./notion-http.ts";
export { NOTION_VERSION, NotionProviderError, type NotionProviderReason } from "./notion-http.ts";
const MAX_QUERY_PAGES = 20;
type Mode = Pick<AppBindings, "SERVICE_MODE">;
function invalid(): never {
  throw new NotionProviderError("destination_changed", true);
}
function ambiguous(): never {
  throw new NotionProviderError("ambiguous_receipt", false);
}
function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) return ambiguous();
  return result.data;
}
const richText = z.array(z.object({ plain_text: z.string().max(2000) })).max(100);
const pageSchema = z.object({
  object: z.literal("page"),
  id: notionId,
  parent: z.object({ type: z.literal("data_source_id"), data_source_id: notionId }),
  properties: z.record(
    z.string(),
    z.object({
      id: z.string().max(128),
      type: z.string().max(64),
      url: z.string().nullable().optional(),
      rich_text: richText.optional(),
      title: richText.optional(),
    }),
  ),
  is_archived: z.boolean().optional(),
  archived: z.boolean().optional(),
  in_trash: z.boolean().optional(),
});
type Page = z.output<typeof pageSchema>;
const errorSchema = z.object({
  object: z.literal("error"),
  status: z.number().int(),
  code: z.string().max(100),
});
const definiteCodes: Readonly<Record<number, readonly string[]>> = {
  400: [
    "invalid_json",
    "invalid_request_url",
    "invalid_request",
    "invalid_grant",
    "validation_error",
    "missing_version",
    "invalid_beta",
  ],
  401: ["unauthorized"],
  403: ["restricted_resource"],
  404: ["object_not_found"],
  429: ["rate_limited"],
};
function refusal(status: number, value: unknown): NotionProviderError {
  const result = errorSchema.safeParse(value);
  if (
    result.success &&
    result.data.status === status &&
    definiteCodes[status]?.includes(result.data.code)
  )
    return new NotionProviderError(
      status === 401
        ? "provider_auth"
        : status === 429
          ? "provider_rate_limit"
          : "provider_refused",
      true,
    );
  return new NotionProviderError("provider_unavailable", false);
}
function text(content: string) {
  return [{ type: "text", text: { content } }];
}

/** Uses stable property IDs unchanged, including Notion's percent encoding.
 * Plain text only: no template, mention, file, markdown or implicit full email.
 */
export function buildNotionTaskRequest(payload: NotionStoredTaskPayload) {
  const s = notionTaskSnapshotSchema.safeParse(payload.snapshot);
  const f = notionFieldMappingSchema.safeParse(payload.fields);
  if (!s.success || !f.success) return invalid();
  const snapshot = s.data,
    fields = f.data;
  if (
    (!fields.project && snapshot.projectId) ||
    (!fields.assignees && snapshot.assigneeIds.length) ||
    (!fields.due && snapshot.dueDate)
  )
    return invalid();
  const properties: Record<string, unknown> = {
    [fields.title]: { title: text(snapshot.title) },
    [fields.source]: { url: snapshot.sourceUrl },
    [fields.reference]: { rich_text: text(snapshot.reference) },
  };
  if (fields.project)
    properties[fields.project] = {
      relation: snapshot.projectId ? [{ id: snapshot.projectId }] : [],
    };
  if (fields.assignees)
    properties[fields.assignees] = {
      people: snapshot.assigneeIds.map((id) => ({ object: "user", id })),
    };
  if (fields.due)
    properties[fields.due] = { date: snapshot.dueDate ? { start: snapshot.dueDate } : null };
  return {
    parent: { type: "data_source_id", data_source_id: snapshot.dataSourceId },
    properties,
    notifications: { mode: "silent" },
    ...(snapshot.notes
      ? {
          children: [
            { object: "block", type: "paragraph", paragraph: { rich_text: text(snapshot.notes) } },
          ],
        }
      : {}),
  };
}
function snapshotPayload(input: NotionStoredTaskPayload): NotionStoredTaskPayload {
  const snapshot = notionTaskSnapshotSchema.safeParse(input.snapshot);
  const fields = notionFieldMappingSchema.safeParse(input.fields);
  if (!snapshot.success || !fields.success) return invalid();
  return { snapshot: snapshot.data, fields: fields.data, schemaHash: input.schemaHash };
}
export interface NotionDataSource {
  id: string;
  name: string;
  properties: z.output<typeof notionPropertySchema>[];
}
export interface NotionChoices {
  choices: { id: string; name: string }[];
  nextCursor: string | null;
  /** True only at the uncapped end of this listing. */
  complete: boolean;
}
const choiceCursor = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) =>
    [...value].every(
      (character) => character.charCodeAt(0) > 31 && character.charCodeAt(0) !== 127,
    ),
  );
const personSchema = z.object({
  object: z.literal("user"),
  id: notionId,
  type: z.enum(["person", "bot"]),
  name: z.string().max(2000).nullable().optional(),
});
function choicePage<T>(
  value: {
    results: T[];
    has_more: boolean;
    next_cursor: string | null;
    request_status?: { type: string };
  },
  inputCursor?: string,
) {
  if (
    value.has_more
      ? !value.next_cursor || value.next_cursor === inputCursor
      : value.next_cursor !== null
  )
    return ambiguous();
  return {
    nextCursor: value.next_cursor,
    complete:
      !value.has_more && (!value.request_status || value.request_status.type === "complete"),
  };
}
function activeProject(page: Page, dataSourceId: string) {
  if (
    page.parent.data_source_id !== dataSourceId ||
    page.is_archived !== false ||
    page.in_trash !== false ||
    page.archived === true
  )
    return invalid();
  const title = Object.values(page.properties).filter((property) => property.type === "title");
  if (title.length !== 1 || !title[0]!.title) return ambiguous();
  return {
    id: page.id,
    name:
      title[0]!.title
        .map((part) => part.plain_text)
        .join("")
        .slice(0, 200) || "Untitled project",
  };
}
export function validateNotionMapping(source: NotionDataSource, fields: NotionFieldMapping) {
  const parsed = notionFieldMappingSchema.safeParse(fields);
  if (!parsed.success) return invalid();
  const expected = {
    title: "title",
    project: "relation",
    assignees: "people",
    due: "date",
    source: "url",
    reference: "rich_text",
  } as const;
  const ids = new Set(source.properties.map((property) => property.id));
  if (ids.size !== source.properties.length) return invalid();
  for (const [key, type] of Object.entries(expected)) {
    const selected = parsed.data[key as keyof NotionFieldMapping];
    if (selected === null) continue;
    const property = source.properties.find((property) => property.id === selected);
    if (
      !property ||
      property.type !== type ||
      (type === "relation" && !property.relatedDataSourceId)
    )
      return invalid();
  }
  return parsed.data.project
    ? source.properties.find((property) => property.id === parsed.data.project)!.relatedDataSourceId
    : null;
}
export async function notionMappingFingerprint(
  source: NotionDataSource,
  fields: NotionFieldMapping,
) {
  validateNotionMapping(source, fields);
  const selected = Object.values(fields)
    .filter((id) => id !== null)
    .sort()
    .map((id) => {
      const property = source.properties.find((property) => property.id === id)!;
      return [property.id, property.type, property.relatedDataSourceId];
    });
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([source.id, selected])),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
function matches(page: Page, payload: NotionStoredTaskPayload) {
  if (page.parent.data_source_id !== payload.snapshot.dataSourceId) return false;
  const properties = Object.values(page.properties);
  const sources = properties.filter((property) => property.id === payload.fields.source);
  const references = properties.filter((property) => property.id === payload.fields.reference);
  return (
    sources.length === 1 &&
    references.length === 1 &&
    sources[0]!.type === "url" &&
    sources[0]!.url === payload.snapshot.sourceUrl &&
    references[0]!.type === "rich_text" &&
    references[0]!.rich_text?.map((part) => part.plain_text).join("") === payload.snapshot.reference
  );
}
/** Fixed-origin bounded transport. It never retries writes or follows redirects.
 * Credentials are supplied per operation by the future connection coordinator;
 * this module does not refresh tokens, mutate journals, or enable an app route.
 */
export function createNotionProvider(env: Mode, options: NotionHttpOptions = {}) {
  const http = createNotionHttp(env, options);
  async function request(
    path: string,
    token: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    assertLiveService(env);
    if (!validNotionToken(token)) return invalid();
    const response = await http(path, `Bearer ${token}`, body, signal);
    if (response.status !== 200) throw refusal(response.status, response.value);
    return response.value;
  }
  return {
    async dataSources(
      token: string,
      query = "",
      cursor?: string,
      signal?: AbortSignal,
    ): Promise<NotionChoices> {
      assertLiveService(env);
      if (query.length > 200 || (cursor !== undefined && !choiceCursor.safeParse(cursor).success))
        return invalid();
      const result = parse(
        z.object({
          object: z.literal("list"),
          results: z
            .array(
              z.object({
                object: z.literal("data_source"),
                id: notionId,
                title: richText,
                in_trash: z.boolean().optional(),
              }),
            )
            .max(100),
          has_more: z.boolean(),
          next_cursor: choiceCursor.nullable(),
        }),
        await request(
          "/search",
          token,
          {
            query,
            page_size: 100,
            filter: { property: "object", value: "data_source" },
            ...(cursor ? { start_cursor: cursor } : {}),
          },
          signal,
        ),
      );
      if (new Set(result.results.map((source) => source.id)).size !== result.results.length)
        return ambiguous();
      return {
        ...choicePage(result, cursor),
        choices: result.results
          .filter((source) => !source.in_trash)
          .map((source) => ({
            id: source.id,
            name:
              source.title
                .map((part) => part.plain_text)
                .join("")
                .slice(0, 200) || "Untitled database",
          })),
      };
    },
    async person(token: string, userId: string, signal?: AbortSignal) {
      assertLiveService(env);
      const id = notionId.safeParse(userId);
      if (!id.success) return invalid();
      const person = parse(
        personSchema,
        await request(`/users/${id.data}`, token, undefined, signal),
      );
      if (person.id !== id.data || person.type !== "person") return invalid();
      return { id: person.id, name: person.name?.slice(0, 200) || "Unnamed person" };
    },
    async peopleChoices(
      token: string,
      cursor?: string,
      signal?: AbortSignal,
    ): Promise<NotionChoices> {
      assertLiveService(env);
      if (cursor !== undefined && !choiceCursor.safeParse(cursor).success) return invalid();
      const query = new URLSearchParams({
        page_size: "100",
        ...(cursor ? { start_cursor: cursor } : {}),
      });
      const result = parse(
        z.object({
          object: z.literal("list"),
          results: z.array(personSchema).max(100),
          has_more: z.boolean(),
          next_cursor: choiceCursor.nullable(),
        }),
        await request(`/users?${query}`, token, undefined, signal),
      );
      if (new Set(result.results.map((person) => person.id)).size !== result.results.length)
        return ambiguous();
      return {
        ...choicePage(result, cursor),
        choices: result.results
          .filter((person) => person.type === "person")
          .map((person) => ({
            id: person.id,
            name: person.name?.slice(0, 200) || "Unnamed person",
          })),
      };
    },
    async project(token: string, projectId: string, dataSourceId: string, signal?: AbortSignal) {
      assertLiveService(env);
      const id = notionId.safeParse(projectId),
        source = notionId.safeParse(dataSourceId);
      if (!id.success || !source.success) return invalid();
      const page = parse(pageSchema, await request(`/pages/${id.data}`, token, undefined, signal));
      if (page.id !== id.data) return invalid();
      return activeProject(page, source.data);
    },
    async projectChoices(
      token: string,
      dataSourceId: string,
      titlePropertyId: string,
      cursor?: string,
      signal?: AbortSignal,
    ): Promise<NotionChoices> {
      assertLiveService(env);
      const id = notionId.safeParse(dataSourceId);
      if (
        !id.success ||
        !notionPropertySchema.shape.id.safeParse(titlePropertyId).success ||
        (cursor !== undefined && !choiceCursor.safeParse(cursor).success)
      )
        return invalid();
      const query = new URLSearchParams({ "filter_properties[]": titlePropertyId });
      const result = parse(
        z.object({
          object: z.literal("list"),
          results: z.array(pageSchema).max(100),
          has_more: z.boolean(),
          next_cursor: choiceCursor.nullable(),
          request_status: z.object({ type: z.string().max(100) }).optional(),
        }),
        await request(
          `/data_sources/${id.data}/query?${query}`,
          token,
          {
            page_size: 100,
            is_archived: false,
            ...(cursor ? { start_cursor: cursor } : {}),
          },
          signal,
        ),
      );
      if (new Set(result.results.map((page) => page.id)).size !== result.results.length)
        return ambiguous();
      const choices = result.results
        .filter((page) => {
          if (
            page.parent.data_source_id !== id.data ||
            page.is_archived !== false ||
            typeof page.in_trash !== "boolean"
          )
            return ambiguous();
          return !page.in_trash;
        })
        .map((page) => activeProject(page, id.data));
      return { ...choicePage(result, cursor), choices };
    },
    async dataSource(
      token: string,
      dataSourceId: string,
      signal?: AbortSignal,
    ): Promise<NotionDataSource> {
      assertLiveService(env);
      const id = notionId.safeParse(dataSourceId);
      if (!id.success) return invalid();
      const source = parse(
        z.object({
          object: z.literal("data_source"),
          id: notionId,
          title: richText.optional(),
          properties: z.record(
            z.string(),
            z.object({
              id: z.string().max(128),
              name: z.string().max(2000),
              type: z.string().max(100),
              relation: z.object({ data_source_id: notionId }).optional(),
            }),
          ),
        }),
        await request(`/data_sources/${id.data}`, token, undefined, signal),
      );
      if (source.id !== id.data || Object.keys(source.properties).length > 100) return ambiguous();
      const properties = Object.values(source.properties).map((property) =>
        parse(notionPropertySchema, {
          id: property.id,
          name: property.name.slice(0, 200),
          type: ["title", "rich_text", "url", "relation", "people", "date"].includes(property.type)
            ? property.type
            : "unsupported",
          relatedDataSourceId:
            property.type === "relation" ? (property.relation?.data_source_id ?? null) : null,
        }),
      );
      if (new Set(properties.map((property) => property.id)).size !== properties.length)
        return ambiguous();
      return {
        id: source.id,
        name:
          source.title
            ?.map((part) => part.plain_text)
            .join("")
            .slice(0, 200) || "Untitled destination",
        properties,
      };
    },
    async createTask(
      token: string,
      input: NotionStoredTaskPayload,
      signal?: AbortSignal,
    ): Promise<{ pageId: string }> {
      assertLiveService(env);
      const payload = snapshotPayload(input);
      const body = buildNotionTaskRequest(payload);
      const page = parse(pageSchema, await request("/pages", token, body, signal));
      if (!matches(page, payload) || page.is_archived || page.archived || page.in_trash)
        throw new NotionProviderError(
          "ambiguous_receipt",
          false,
          page.parent.data_source_id === payload.snapshot.dataSourceId ? [page.id] : [],
        );
      return { pageId: page.id };
    },
    /** Zero or incomplete matches never prove absence. Both archive partitions
     * must be fully read before a single match can authorize journal adoption.
     */
    async findTask(
      token: string,
      input: NotionStoredTaskPayload,
      signal?: AbortSignal,
    ): Promise<{ pageIds: string[]; complete: boolean; reason?: NotionProviderReason }> {
      assertLiveService(env);
      const payload = snapshotPayload(input);
      buildNotionTaskRequest(payload);
      const pageIds = new Set<string>();
      const list = z.object({
        object: z.literal("list"),
        results: z.array(pageSchema).max(100),
        has_more: z.boolean(),
        next_cursor: z.string().min(1).max(1024).nullable(),
        request_status: z.object({ type: z.string().max(100) }).optional(),
      });
      for (const archived of [false, true]) {
        let cursor: string | null = null;
        const cursors = new Set<string>();
        for (let n = 0; n < MAX_QUERY_PAGES; n++) {
          let result: z.output<typeof list>;
          try {
            result = parse(
              list,
              await request(
                `/data_sources/${payload.snapshot.dataSourceId}/query`,
                token,
                {
                  page_size: 100,
                  is_archived: archived,
                  filter: {
                    property: payload.fields.reference,
                    rich_text: { equals: payload.snapshot.reference },
                  },
                  ...(cursor ? { start_cursor: cursor } : {}),
                },
                signal,
              ),
            );
          } catch (error) {
            assertLiveService(env);
            if (!(error instanceof NotionProviderError)) throw error;
            return { pageIds: [...pageIds], complete: false, reason: error.reason };
          }
          for (const page of result.results) {
            if (!matches(page, payload)) return { pageIds: [...pageIds], complete: false };
            pageIds.add(page.id);
            if (pageIds.size > 1) return { pageIds: [...pageIds], complete: false };
          }
          if (result.request_status && result.request_status.type !== "complete")
            return { pageIds: [...pageIds], complete: false };
          if (!result.has_more) {
            if (result.next_cursor !== null) return { pageIds: [...pageIds], complete: false };
            break;
          }
          if (!result.next_cursor || cursors.has(result.next_cursor) || n === MAX_QUERY_PAGES - 1)
            return { pageIds: [...pageIds], complete: false };
          cursors.add(result.next_cursor);
          cursor = result.next_cursor;
        }
      }
      return { pageIds: [...pageIds], complete: true };
    },
  };
}
type ProviderImplementation = ReturnType<typeof createNotionProvider>;
export type NotionProvider = Pick<
  ProviderImplementation,
  "dataSource" | "createTask" | "findTask"
> &
  Partial<
    Pick<
      ProviderImplementation,
      "dataSources" | "person" | "peopleChoices" | "project" | "projectChoices"
    >
  >;
