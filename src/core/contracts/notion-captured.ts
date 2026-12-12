import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { notionId, notionTaskSnapshotSchema, notionFieldMappingSchema } from "./notion-types.ts";

/** Development-only fixture contracts; the Worker guards every route by mode. */
export const capturedNotionOutcomeSchema = z.enum([
  "accept",
  "accept_unknown",
  "refuse",
  "unknown",
  "duplicate_unknown",
]);
export const seedCapturedNotion = defineEndpoint({
  method: "POST",
  path: "/api/dev/notion/fixture",
  maxRequestBytes: 512,
  body: z.object({}).strict(),
  response: z.object({
    workspaceId: notionId,
    taskDataSourceId: notionId,
    projectDataSourceId: notionId,
  }),
});
export const setCapturedNotionOutcome = defineEndpoint({
  method: "POST",
  path: "/api/dev/notion/outcome",
  maxRequestBytes: 512,
  body: z.object({ next: capturedNotionOutcomeSchema }).strict(),
  response: z.object({ recorded: z.literal(true) }),
});
export const getCapturedNotionAudit = defineEndpoint({
  method: "GET",
  path: "/api/dev/notion/capture",
  response: z.object({
    pages: z
      .array(
        z.object({
          pageId: notionId,
          snapshot: notionTaskSnapshotSchema,
          fields: notionFieldMappingSchema,
        }),
      )
      .max(100),
    complete: z.boolean(),
  }),
});
