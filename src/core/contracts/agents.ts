import { COMPOSED_FORMAT_FIELD } from "../mail-compose.ts";
import { z } from "zod";
import {
  draftInput,
  folderSchema,
  isoInstant,
  mailQuery,
  mailSchema,
  eventSchema,
} from "./mail.ts";
import { conversationSchema } from "./mail-conversations.ts";
import { defineEndpoint } from "../api/endpoint.ts";
import { attachmentSchema } from "./attachments.ts";
export const AGENT_SCOPE_LABELS: Readonly<Record<string, string>> = {
  openid: "Identify your account",
  profile: "Read your account name",
  offline_access: "Stay connected until you revoke access",
  "profile:read": "Read your name and recovery email",
  "mail:read": "Read messages and categories in your workspaces",
  "mail:draft": "Create drafts for your review",
  "mail:manage": "Organize messages, classify email and edit drafts",
  "categories:manage": "Create, edit and remove email categories",
  "files:read": "Read file attachments on your messages",
  "calendar:read": "Read your calendar",
  "calendar:write": "Create calendar events",
  "calendar:manage": "Edit and remove calendar events",
};
export const AGENT_SCOPES = Object.keys(AGENT_SCOPE_LABELS);

export const grantSchema = z.object({
  id: z.string(),
  clientName: z.string(),
  scopes: z.array(z.string()),
});
export const listGrants = defineEndpoint({
  method: "GET",
  path: "/api/agent-grants",
  response: z.object({ grants: z.array(grantSchema) }),
});
export const revokeGrant = defineEndpoint({
  method: "DELETE",
  path: "/api/agent-grants/:id",
  params: z.object({ id: z.string() }),
  response: z.object({ revoked: z.literal(true) }),
});

// Discovery returns bounded previews, never complete bodies. Read by owned ID for full content.
export const mailSummarySchema = mailSchema
  .omit({
    text: true,
    confidence: true,
    classificationModel: true,
    replyToId: true,
    originFolder: true,
    cc: true,
    bcc: true,
    headerTo: true,
    replyTo: true,
    rfcMessageId: true,
    inReplyTo: true,
    references: true,
    providerMessageId: true,
    headersKnown: true,
    envelopeTo: true,
    activeSendAttemptId: true,
    sendRevision: true,
  })
  .extend({
    id: z.string().min(1).max(64),
    mailboxId: z.string().min(1).max(64),
    categoryId: z.string().max(64).nullable(),
    deliveryState: z.string().max(32),
    receivedAt: z.iso.datetime().max(40),
    from: z.string().max(400),
    to: z.string().max(400),
    senderName: z.string().max(160),
    subject: z.string().max(400),
    preview: z.string().max(480),
    textBytes: z.number().int().min(0),
    previewTruncated: z.boolean(),
    headersTruncated: z.boolean(),
    url: z.url().max(2048),
  });
export const agentMailPage = z.object({
  messages: z.array(mailSummarySchema).max(50),
  nextCursor: z.string().nullable(),
});
// Mutation receipts identify the result without granting full message-body reads.
export const agentMailMutation = mailSchema
  .pick({
    id: true,
    folder: true,
    originFolder: true,
    unread: true,
    starred: true,
    categoryId: true,
    confidence: true,
    classificationModel: true,
    deliveryState: true,
  })
  .extend({ url: z.url() });
export const agentMailPatch = z
  .object({
    folder: z
      .enum(["inbox", "trash"])
      .optional()
      .describe("Move the message. Spam changes and sending are not available to agents."),
    unread: z.boolean().optional().describe("true marks unread; false marks read."),
    starred: z.boolean().optional(),
    categoryId: z
      .string()
      .min(1)
      .max(64)
      .nullable()
      .optional()
      .describe("A category id from the category list; null clears the category."),
  })
  .refine((body) => Object.keys(body).length > 0, "Choose a message change.")
  .describe("At least one change. Omitted fields stay as they are.");
export const workspaceInput = z.object({
  organizationId: z.string().min(1).max(64).describe("Workspace id from list_workspaces."),
});
export const agentIdInput = z.object({
  id: z.string().min(1).max(64).describe("Message id from a search result or receipt."),
});
export const agentUpdateMailInput = agentIdInput.extend({ changes: agentMailPatch });
export const MAX_AGENT_BULK_MESSAGES = 20;
export const agentBulkUpdateMailInput = z.object({
  ids: z
    .array(z.string().min(1).max(64))
    .min(1)
    .max(MAX_AGENT_BULK_MESSAGES)
    .refine((ids) => new Set(ids).size === ids.length, "List each message once.")
    .describe("Message ids from search results."),
  changes: agentMailPatch,
});
export const agentErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
  next: z.string().optional(),
});
export const agentBulkMailResult = z.object({
  results: z
    .array(
      z.union([
        z.object({ id: z.string(), ok: z.literal(true), message: agentMailMutation }),
        z.object({ id: z.string(), ok: z.literal(false), error: agentErrorSchema }),
      ]),
    )
    .max(MAX_AGENT_BULK_MESSAGES),
});
export const agentClassifyInput = agentIdInput.extend({
  model: z
    .enum(["clef", "clef-flash"])
    .default("clef-flash")
    .describe("clef-flash is faster; clef is more careful."),
});
/** Agent search uses JSON booleans and a descriptive text field; HTTP keeps query-string types. */
export const agentMailSearchInput = z.object({
  query: z
    .string()
    .max(200)
    .optional()
    .describe("Text matched against subject, body, sender name and addresses."),
  folder: folderSchema.optional().describe("Omit to search every folder."),
  mailboxId: z.string().min(1).max(64).optional().describe("Mailbox id from the mailbox list."),
  categoryId: z.string().min(1).max(64).optional().describe("Category id from the category list."),
  starred: z.boolean().optional(),
  unread: z.boolean().optional(),
  after: isoInstant
    .optional()
    .describe("Only mail received after this ISO 8601 time (Z or offset)."),
  before: isoInstant
    .optional()
    .describe("Only mail received before this ISO 8601 time (Z or offset)."),
  cursor: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("nextCursor from the previous page; keep the other filters identical."),
});
export function agentMailQuery({
  query,
  starred,
  unread,
  ...filters
}: z.output<typeof agentMailSearchInput>): z.input<typeof mailQuery> {
  return {
    ...filters,
    ...(query === undefined ? {} : { q: query }),
    ...(starred === undefined ? {} : { starred: starred ? "true" : "false" }),
    ...(unread === undefined ? {} : { unread: unread ? "true" : "false" }),
  };
}
export const agentConversationInput = agentIdInput.extend({
  cursor: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("nextCursor from the previous page of this conversation."),
});
// Agent file reads stay small enough for a tool response; larger files remain a human download.
export const MAX_AGENT_FILE_BYTES = 1024 * 1024;
export const agentFileInput = agentIdInput.extend({
  attachmentId: z.string().min(1).max(64).describe("Attachment id from the message's file list."),
});
export const agentFileList = z.object({
  attachments: z.array(attachmentSchema).max(1000),
  url: z.url(),
});
export const agentFileRead = z.object({
  attachment: attachmentSchema,
  content: z.string().max(4 * Math.ceil(MAX_AGENT_FILE_BYTES / 3)),
  url: z.url(),
});
// MCP carries the bytes as an embedded resource (files up to MAX_AGENT_FILE_BYTES) and a
// short-lived download link (any size); structured content holds no bytes (ADR 0261).
export const agentFileReceipt = agentFileRead.omit({ content: true }).extend({
  download: z.object({
    url: z.url().describe("GET this URL, without cookies or a token, for the file's exact bytes."),
    expiresAt: z.iso.datetime().describe("The link stops working after this time."),
  }),
  embedded: z
    .boolean()
    .describe("Whether the bytes are also embedded in this result (files up to 1 MiB)."),
});
export const linkedMailSchema = mailSchema.extend({ url: z.url() });
export const agentConversationPage = z.object({
  conversation: conversationSchema,
  messages: z.array(linkedMailSchema).max(25),
  nextCursor: z.string().nullable(),
});
export const linkedEventSchema = eventSchema.extend({ url: z.url() });
export const agentEventPage = z.object({
  events: z.array(linkedEventSchema).max(50),
  nextCursor: z.string().nullable(),
});
export const searchAgentMail = defineEndpoint({
  method: "GET",
  path: "/api/agent/mail",
  query: mailQuery,
  response: agentMailPage,
});
export const appLinkInput = z
  .object({
    workspace: z.string().min(1).max(64).optional(),
    mail: z.string().min(1).max(64).optional(),
    event: z.string().min(1).max(64).optional(),
  })
  .refine((v) => !(v.mail && v.event), "Choose a message or an event to open.");

// Agent retries carry their own immutable identity; human composer APIs stay compatible.
const requestId = z
  .uuid()
  .describe("A UUID you generate before calling and retain until you have the receipt.");
export const agentDraftCreateInput = draftInput.extend({ requestId });
export const agentDraftEditInput = agentDraftCreateInput.extend({
  id: z.string().min(1).max(64).describe("Draft message id."),
  expectedRevision: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER - 1)
    .describe("The draft's current sendRevision, or appliedRevision from its last receipt."),
});
export const agentDraftOperationInput = z.object({
  requestId: z.uuid().describe("The requestId of the create or edit call to recover."),
});
export const agentDraftReceipt = z.object({
  requestId: z.uuid(),
  kind: z.enum(["create", "edit"]),
  id: z.string().min(1).max(64),
  appliedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  available: z.boolean(),
  url: z.url(),
});
/** Forward one owned message as a draft for human review, carrying its files (ADR 0262). */
export const agentForwardInput = z.object({
  requestId,
  id: z.string().min(1).max(64).describe("Message id to forward."),
  to: draftInput.shape.to,
  cc: draftInput.shape.cc,
  bcc: draftInput.shape.bcc,
  text: z
    .string()
    .max(20000)
    .default("")
    .describe(`Note placed above the forwarded message. ${COMPOSED_FORMAT_FIELD}`),
  mailboxId: z
    .string()
    .min(1)
    .max(64)
    .nullable()
    .default(null)
    .describe("Sending mailbox id, or null for the mailbox that received the message."),
});
export const agentForwardReceipt = z.object({
  operation: agentDraftReceipt,
  attachments: z.object({
    copied: z.number().int().min(0).describe("Original files now attached to the draft."),
    total: z.number().int().min(0).describe("Files on the original message."),
  }),
  notice: z
    .string()
    .nullable()
    .describe("Why some files were not attached, or null when all were."),
});
export const stageAgentDraft = defineEndpoint({
  method: "POST",
  path: "/api/agent/drafts",
  body: agentDraftCreateInput,
  maxRequestBytes: 1024 * 1024,
  response: z.object({ operation: agentDraftReceipt }),
});
export const reviseAgentDraft = defineEndpoint({
  method: "PUT",
  path: "/api/agent/drafts/:id",
  params: agentIdInput,
  body: agentDraftEditInput.omit({ id: true }),
  maxRequestBytes: 1024 * 1024,
  response: z.object({ operation: agentDraftReceipt }),
});
export const getAgentDraftOperation = defineEndpoint({
  method: "GET",
  path: "/api/agent/draft-operations/:requestId",
  params: agentDraftOperationInput,
  response: z.object({ operation: agentDraftReceipt }),
});

// Human review of this person's agent work; no new agent permission or body reads.
export const agentDraftReviewSchema = z.object({
  id: z.string().min(1).max(64),
  subject: z.string().max(400),
  kind: z.enum(["create", "edit"]),
  via: z.enum(["browser", "connection"]),
  preparedAt: z.number().int().nonnegative(),
  changed: z.boolean(),
  sendNeedsReview: z.boolean(),
});
export type AgentDraftReview = z.output<typeof agentDraftReviewSchema>;
export const agentDraftReviewCursor = z
  .string()
  .max(80)
  .regex(/^\d{1,16}:[a-f0-9-]{36}$/)
  .refine((value) => {
    const [time, id] = value.split(":");
    return Number.isSafeInteger(Number(time)) && z.uuid().safeParse(id).success;
  });
export const listAgentDrafts = defineEndpoint({
  method: "GET",
  path: "/api/agent/drafts",
  query: z.object({ cursor: agentDraftReviewCursor.optional() }),
  response: z.object({
    drafts: z.array(agentDraftReviewSchema).max(30),
    nextCursor: agentDraftReviewCursor.nullable(),
  }),
});
