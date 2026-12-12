import { z } from "zod";

const id = z.string().min(1).max(64);
export const notionRevision = z.number().int().nonnegative().safe();
export const notionId = z
  .string()
  .regex(/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i)
  .transform((value) => {
    const hex = value.replaceAll("-", "").toLowerCase();
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  });
export const notionPropertyId = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (value) =>
      value === value.trim() &&
      [...value].every(
        (character) => character.charCodeAt(0) > 31 && character.charCodeAt(0) !== 127,
      ) &&
      !["__proto__", "prototype", "constructor"].includes(value),
    "Choose a valid destination property.",
  );

export const notionFieldMappingSchema = z
  .object({
    title: notionPropertyId,
    project: notionPropertyId.nullable(),
    assignees: notionPropertyId.nullable(),
    due: notionPropertyId.nullable(),
    source: notionPropertyId,
    reference: notionPropertyId,
  })
  .strict()
  .superRefine((value, context) => {
    const selected = Object.values(value).filter((field) => field !== null);
    if (new Set(selected).size !== selected.length)
      context.addIssue({ code: "custom", message: "Choose a different property for each field." });
  });
export type NotionFieldMapping = z.output<typeof notionFieldMappingSchema>;

export const notionTaskValuesSchema = z
  .object({
    title: z.string().trim().min(1, "Give this task a title.").max(200),
    notes: z.string().max(2000),
    projectId: notionId.nullable(),
    assigneeIds: z
      .array(notionId)
      .max(20)
      .refine((values) => new Set(values).size === values.length, "Choose each assignee once."),
    dueDate: z.iso.date().nullable(),
  })
  .strict();
export type NotionTaskValues = z.output<typeof notionTaskValuesSchema>;

export const notionConnectionSchema = z.object({
  id: z.uuid(),
  workspaceId: notionId.nullable(),
  workspaceName: z.string().max(200).nullable(),
  state: z.enum(["connecting", "active", "reconnect_required", "revoked"]),
  revision: notionRevision,
  connectedAt: z.number().int().nullable(),
});
export type NotionConnection = z.output<typeof notionConnectionSchema>;
export const notionAuthorizationState = z.enum([
  "pending",
  "exchanging",
  "complete",
  "failed",
  "expired",
  "unknown",
]);
export const notionAuthorizationSchema = z.object({
  id: z.uuid(),
  state: notionAuthorizationState,
  revision: notionRevision,
  expiresAt: z.number().int(),
  canRestart: z.boolean(),
  connection: notionConnectionSchema.nullable(),
});
export type NotionAuthorization = z.output<typeof notionAuthorizationSchema>;
export const notionOAuthNonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const notionAuthorizationCode = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) =>
    [...value].every(
      (character) => character.charCodeAt(0) >= 33 && character.charCodeAt(0) <= 126,
    ),
  );
export const notionMappingSchema = z.object({
  id: z.uuid(),
  connectionId: z.uuid(),
  dataSourceId: notionId,
  dataSourceName: z.string().max(200),
  projectDataSourceId: notionId.nullable(),
  fields: notionFieldMappingSchema,
  enabled: z.boolean(),
  revision: notionRevision,
});
export type NotionMapping = z.output<typeof notionMappingSchema>;
export const notionPropertySchema = z.object({
  id: notionPropertyId,
  name: z.string().max(200),
  type: z.enum(["title", "rich_text", "url", "relation", "people", "date", "unsupported"]),
  relatedDataSourceId: notionId.nullable(),
});
export const notionChoiceSchema = z.object({ id: notionId, name: z.string().max(200) });

export const notionTaskState = z.enum([
  "preparing",
  "writing",
  "created",
  "not_created",
  "unknown",
  "conflict",
  "cancelled",
]);
export const notionTaskReason = z.enum([
  "connection_unavailable",
  "destination_changed",
  "mail_unavailable",
  "authority_changed",
  "provider_refused",
  "provider_auth",
  "provider_rate_limit",
  "provider_unavailable",
  "timeout",
  "receipt_missing",
  "ambiguous_receipt",
  "multiple_matches",
  "source_changed",
  "transport_unconfigured",
  "cancelled",
]);
export const notionTaskSnapshotSchema = notionTaskValuesSchema.extend({
  workspaceId: notionId,
  dataSourceId: notionId,
  mappingRevision: notionRevision,
  sourceMailId: id,
  sourceUrl: z
    .url()
    .max(2048)
    .refine((value) => {
      const url = new URL(value);
      return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password;
    }),
  reference: z.string().min(1).max(100),
});
export type NotionTaskSnapshot = z.output<typeof notionTaskSnapshotSchema>;
export const notionTaskAttemptSchema = z.object({
  id: z.uuid(),
  taskId: z.uuid(),
  mailId: id.nullable(),
  state: notionTaskState,
  revision: notionRevision,
  createdAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  updatedAt: z.number().int(),
  leaseUntil: z.number().int(),
  reason: notionTaskReason.nullable(),
  snapshot: notionTaskSnapshotSchema,
  pageId: notionId.nullable(),
  pageUrl: z
    .string()
    .regex(/^https:\/\/www\.notion\.so\/[a-f0-9]{32}$/)
    .nullable(),
  canReconcile: z.boolean(),
  canRetry: z.boolean(),
});
export type NotionTaskAttempt = z.output<typeof notionTaskAttemptSchema>;
export const notionTaskReceiptSchema = z.object({
  taskId: z.uuid(),
  taskState: z.enum(["open", "created", "conflict"]),
  attempt: notionTaskAttemptSchema,
  /** Another already-bound attempt is returned without another external write. */
  existing: z.boolean(),
});
export type NotionTaskReceipt = z.output<typeof notionTaskReceiptSchema>;
