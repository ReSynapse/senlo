import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import {
  notionChoiceSchema,
  notionConnectionSchema,
  notionFieldMappingSchema,
  notionId,
  notionMappingSchema,
  notionPropertySchema,
  notionRevision,
  notionTaskReceiptSchema,
  notionTaskValuesSchema,
  notionAuthorizationSchema,
  notionOAuthNonce,
  notionAuthorizationCode,
} from "./notion-types.ts";

const id = z.string().min(1).max(64);
const params = z.object({ id });
export const getNotionSettings = defineEndpoint({
  method: "GET",
  path: "/api/notion/settings",
  response: z.object({
    available: z.boolean(),
    canManage: z.boolean(),
    connection: notionConnectionSchema.nullable(),
    mapping: notionMappingSchema.nullable(),
    authorization: notionAuthorizationSchema.nullable(),
    mode: z.enum(["notion", "captured"]).default("notion"),
  }),
});
export const beginNotionConnection = defineEndpoint({
  method: "POST",
  path: "/api/notion/connect",
  maxRequestBytes: 1024,
  body: z.object({ id: z.uuid(), channel: z.enum(["web", "native"]).default("web") }).strict(),
  response: z.object({
    id: z.uuid(),
    authorizeUrl: z
      .url()
      .max(4096)
      .refine((value) => {
        const url = new URL(value);
        return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password;
      }),
  }),
});
export const getNotionConnectionAttempt = defineEndpoint({
  method: "GET",
  path: "/api/notion/connection-attempts/:id",
  params: z.object({ id: z.uuid() }),
  response: z.object({ authorization: notionAuthorizationSchema }),
});
export const completeNotionConnection = defineEndpoint({
  method: "POST",
  path: "/api/notion/connect/complete",
  maxRequestBytes: 4096,
  body: z
    .object({
      id: z.uuid(),
      state: notionOAuthNonce,
      code: notionAuthorizationCode,
    })
    .strict(),
  response: z.object({ authorization: notionAuthorizationSchema }),
});
export const disconnectNotionConnection = defineEndpoint({
  method: "POST",
  path: "/api/notion/disconnect",
  maxRequestBytes: 1024,
  body: z.object({ id: z.uuid(), revision: notionRevision }).strict(),
  response: z.object({ connection: notionConnectionSchema }),
});
export const inspectNotionDataSource = defineEndpoint({
  method: "GET",
  path: "/api/notion/data-sources/:id",
  params: z.object({ id: notionId }),
  response: z.object({
    id: notionId,
    name: z.string().max(200),
    properties: z.array(notionPropertySchema).max(100),
  }),
});
export const searchNotionDataSources = defineEndpoint({
  method: "GET",
  path: "/api/notion/data-sources",
  query: z.object({
    q: z.string().trim().max(200).default(""),
    cursor: z.string().min(1).max(1024).optional(),
  }),
  response: z.object({
    choices: z.array(notionChoiceSchema).max(100),
    nextCursor: z.string().max(1024).nullable(),
    complete: z.boolean(),
  }),
});
export const saveNotionMappingInput = z
  .object({
    id: z.uuid(),
    connectionId: z.uuid(),
    connectionRevision: notionRevision,
    dataSourceId: notionId,
    fields: notionFieldMappingSchema,
    enabled: z.boolean(),
    revision: notionRevision.nullable(),
  })
  .strict();
export const saveNotionMapping = defineEndpoint({
  method: "POST",
  path: "/api/notion/mapping",
  maxRequestBytes: 4096,
  body: saveNotionMappingInput,
  response: z.object({ mapping: notionMappingSchema }),
});
export const getNotionTaskOptions = defineEndpoint({
  method: "GET",
  path: "/api/notion/task-options",
  query: z.object({
    kind: z.enum(["projects", "assignees"]),
    mappingId: z.uuid(),
    mappingRevision: z.coerce.number().int().nonnegative().safe(),
    cursor: z.string().max(1024).optional(),
  }),
  response: z.object({
    choices: z.array(notionChoiceSchema).max(100),
    nextCursor: z.string().max(1024).nullable(),
    complete: z.boolean(),
  }),
});
export const getMailNotionTask = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/notion-task",
  params,
  query: z.object({ dataSourceId: notionId.optional() }),
  response: z.object({ receipt: notionTaskReceiptSchema.nullable() }),
});
export const createNotionTaskInput = notionTaskValuesSchema.extend({
  id: z.uuid(),
  mappingId: z.uuid(),
  mappingRevision: notionRevision,
});
export const createMailNotionTask = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/notion-task",
  params,
  maxRequestBytes: 16 * 1024,
  body: createNotionTaskInput,
  response: z.object({ receipt: notionTaskReceiptSchema }),
});
export const getNotionTaskAttempt = defineEndpoint({
  method: "GET",
  path: "/api/notion/task-attempts/:id",
  params: z.object({ id: z.uuid() }),
  response: z.object({ receipt: notionTaskReceiptSchema }),
});
export const reconcileNotionTaskAttempt = defineEndpoint({
  method: "POST",
  path: "/api/notion/task-attempts/:id/reconcile",
  params: z.object({ id: z.uuid() }),
  maxRequestBytes: 1024,
  body: z.object({ revision: notionRevision }).strict(),
  response: z.object({ receipt: notionTaskReceiptSchema }),
});
export const retryNotionTaskInput = notionTaskValuesSchema.extend({
  id: z.uuid(),
  revision: notionRevision,
  mappingId: z.uuid(),
  mappingRevision: notionRevision,
});
export const retryNotionTaskAttempt = defineEndpoint({
  method: "POST",
  path: "/api/notion/task-attempts/:id/retry",
  params: z.object({ id: z.uuid() }),
  maxRequestBytes: 16 * 1024,
  body: retryNotionTaskInput,
  response: z.object({ receipt: notionTaskReceiptSchema }),
});
