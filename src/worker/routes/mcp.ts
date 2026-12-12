import { eligibleAgentSession, agentSecurityBinding } from "../account-security-auth.ts";
import { createSecurityScope } from "../account-security-guard.ts";
import { securityActor, securityGeneration } from "../account-security.ts";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { Hono } from "hono";
import { requireMcpAuth } from "@better-auth/mcp";
import { createInsufficientScopeError } from "better-auth/oauth2";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  oauthConsent,
  oauthClient,
  category,
  mailbox,
  member,
  organization,
  user,
} from "../db/schema/index.ts";
import {
  categoryInput,
  eventInput,
  eventEditInput,
  eventQuery,
  mailSchema,
  eventSchema,
  eventScope,
  categorySchema,
  mailboxSchema,
} from "../../core/contracts/mail.ts";
import {
  agentDraftCreateInput,
  agentDraftEditInput,
  agentDraftOperationInput,
  agentDraftReceipt,
  agentForwardInput,
  agentForwardReceipt,
  agentMailPage,
  agentEventPage,
  agentMailSearchInput,
  agentMailQuery,
  agentConversationInput,
  agentConversationPage,
  linkedMailSchema,
  linkedEventSchema,
  agentMailMutation,
  agentIdInput,
  agentUpdateMailInput,
  agentBulkUpdateMailInput,
  agentBulkMailResult,
  agentClassifyInput,
  agentFileInput,
  agentFileList,
  agentFileReceipt,
  workspaceInput,
  MAX_AGENT_FILE_BYTES,
} from "../../core/contracts/agents.ts";
import { attachmentSchema } from "../../core/contracts/attachments.ts";
import { mailResult, eventResult, appPath } from "../../core/agent-results.ts";
import {
  AGENT_TOOL_POLICY,
  agentInstructions,
  agentToolAllowed,
  agentToolDescriptions,
  agentToolError,
  type AgentToolName,
  type AgentToolPolicy,
} from "../../core/agent-tools.ts";
import type { AppEnv } from "../env.ts";
import {
  ownedMail,
  searchMailSummaries,
  updateMessage,
  restoreMessage,
  classifyMessage,
  addCategory,
  editCategory,
  removeCategory,
} from "../mail-service.ts";
import { readEvent, searchEvents, addEvent, editEvent, removeEvent } from "../calendar-service.ts";
import { listCalendars } from "../calendars.ts";
import { calendarSchema } from "../../core/contracts/calendars.ts";
import { readConversation } from "../mail-conversations.ts";
import { consentScopes } from "../oauth-scopes.ts";
import { hydrateMailHeaders } from "../mail-headers.ts";
import { termsRequirement, TERMS_REQUIRED } from "../terms.ts";
import { accountSuspended } from "../operator-restrictions.ts";
import {
  attachmentBytes,
  attachmentRows,
  downloadOwnedAttachment,
  encodeFile,
} from "../attachments.ts";
import { agentFileLinkPath, readAgentFileLink } from "../agent-file-links.ts";
import { stageForwardDraft } from "../agent-forward.ts";
import { attachmentDisposition, downloadRequest } from "../file-download.ts";
import { loadSigningKeys } from "../signing-keys.ts";

import {
  safeAgentDraftTool,
  stageDraftOperation,
  findAgentDraftOperation,
  UnconfirmedDraftError,
  type DraftActor,
} from "../agent-drafts.ts";

// Matches the HTTP agent draft endpoints, so every schema-valid draft fits one call.
const MCP_MAX_REQUEST_BYTES = 1024 * 1024;
// The write limiter's window (cloudflare.config.ts); Workers Rate Limiting reports no reset time.
const WRITE_RETRY_AFTER_SECONDS = 60;

type ToolResult = {
  content: (
    | { type: "text"; text: string }
    | {
        type: "resource";
        resource: { uri: string; mimeType: string; blob: string };
      }
  )[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
};
type RpcMessage = { id?: unknown; method?: unknown; params?: { name?: unknown } };

const result = (data: Record<string, unknown>): ToolResult => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
  structuredContent: data,
});
const rpcError = (
  id: unknown,
  code: number,
  message: string,
  status: number,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
const isTool = (name: unknown): name is AgentToolName =>
  typeof name === "string" && Object.hasOwn(AGENT_TOOL_POLICY, name);

export function mcpRoutes(app: Hono<AppEnv>) {
  app.on(["GET", "DELETE"], "/api/mcp", (c) => c.text("Use POST for stateless MCP.", 405));
  // `read_email_file` download links (ADR 0261). The signed link names who asked for which
  // file; access is rechecked here as the MCP route would, and every refusal looks the same.
  app.get("/api/agent-files", async (c) => {
    const gone = () =>
      c.json(
        {
          error: {
            code: "not_found",
            message: "This download link expired or was revoked. Call read_email_file again.",
          },
        },
        404,
      );
    const link = await readAgentFileLink(c.env, c.req.query("link") ?? "");
    if (!link || !(await eligibleAgentSession(c, link.userId, link.sessionId))) return gone();
    if (await termsRequirement(c.env, c.var.accountSecurityDB, link.userId)) return gone();
    const [grant] = await c.var.db
      .select({ scopes: oauthConsent.scopes })
      .from(oauthConsent)
      .innerJoin(oauthClient, eq(oauthConsent.clientId, oauthClient.clientId))
      .where(
        and(
          eq(oauthConsent.id, link.grantId),
          eq(oauthConsent.userId, link.userId),
          eq(oauthClient.disabled, false),
        ),
      )
      .limit(1);
    if (!grant || !agentToolAllowed("read_email_file", new Set(consentScopes(grant.scopes))))
      return gone();
    const [membership] = await c.var.db
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.userId, link.userId), eq(member.organizationId, link.organizationId)))
      .limit(1);
    if (!membership) return gone();
    let download: Awaited<ReturnType<typeof downloadOwnedAttachment>>;
    try {
      download = await downloadOwnedAttachment(
        c.env,
        link.organizationId,
        link.mailId,
        link.attachmentId,
        downloadRequest((name) => c.req.header(name)),
      );
    } catch (error) {
      // A message or file deleted since the link was issued is refused like the rest.
      if (error instanceof HTTPException && error.status === 404) return gone();
      throw error;
    }
    const { attachment, file } = download;
    c.var.event.set({ agentFileDownload: file.status });
    // Opaque bytes: a navigated download never renders or runs as a page.
    return new Response(file.body, {
      status: file.status,
      headers: {
        ...file.headers,
        "Content-Type": "application/octet-stream",
        "Content-Disposition": attachmentDisposition(attachment.filename),
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
  app.post(
    "/api/mcp",
    bodyLimit({
      maxSize: MCP_MAX_REQUEST_BYTES,
      onError: () =>
        rpcError(
          null,
          -32600,
          "Request exceeds 1 MiB. Send fewer batched calls or a shorter draft.",
          413,
        ),
    }),
    (c) => {
      const origin = c.env.APP_URL || new URL(c.req.url).origin;
      const revoked = () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32000,
              message: "Connection revoked. Connect again.",
            },
          }),
          {
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp", error="invalid_token"`,
            },
          },
        );
      return requireMcpAuth(
        c.var.auth,
        async (request, claims) => {
          const userId = claims.sub;
          if (!userId) return revoked();
          const clientId = typeof claims.client_id === "string" ? claims.client_id : null;
          if (!clientId) return revoked();
          const sessionId =
            typeof claims["https://senlo.me/session"] === "string"
              ? (claims["https://senlo.me/session"] as string)
              : typeof claims.sid === "string"
                ? claims.sid
                : null;
          if (!(await eligibleAgentSession(c, userId, sessionId))) return revoked();
          // Suspension deletes sessions and tokens; this covers any that raced it (ADR 0154).
          if (await accountSuspended(c.var.accountSecurityDB, userId)) return revoked();
          const stored = await c.env.DB.prepare(
            "SELECT token FROM session WHERE id=? AND user_id=?",
          )
            .bind(sessionId, userId)
            .first<{ token: string }>();
          if (!stored) return revoked();
          const current = await (
            await c.var.auth.$context
          ).internalAdapter.findSession(stored.token);
          if (!current) return revoked();
          c.set("session", current);
          const protection = await securityActor(c);
          if (protection.mandatory) {
            const binding = await agentSecurityBinding(c, userId, sessionId!);
            if (
              claims["https://senlo.me/security-generation"] !== securityGeneration(c.env) ||
              claims["https://senlo.me/security-epoch"] !== binding.epoch ||
              claims["https://senlo.me/factor-generation"] !== binding.factorGeneration
            )
              return revoked();
          }
          c.var.setSecurityWriteScope(await createSecurityScope(c, protection));
          // Agents act for the account, so they meet the same terms gate (ADR 0153).
          if (await termsRequirement(c.env, c.var.accountSecurityDB, userId))
            return rpcError(null, -32000, TERMS_REQUIRED, 403);
          const [grant] = await c.var.db
            .select({
              id: oauthConsent.id,
              scopes: oauthConsent.scopes,
              createdAt: oauthConsent.createdAt,
            })
            .from(oauthConsent)
            .innerJoin(oauthClient, eq(oauthConsent.clientId, oauthClient.clientId))
            .where(
              and(
                eq(oauthConsent.userId, userId),
                eq(oauthConsent.clientId, clientId),
                eq(oauthClient.disabled, false),
              ),
            )
            .limit(1);
          if (
            !grant ||
            claims["https://senlo.me/consent"] !== grant.id ||
            typeof claims.iat !== "number" ||
            claims.iat < Math.floor(grant.createdAt.getTime() / 1000)
          )
            return revoked();
          const granted = new Set(consentScopes(grant.scopes));
          const scopes = new Set(
            typeof claims.scope === "string"
              ? claims.scope.split(" ").filter((s) => granted.has(s))
              : [],
          );
          async function workspace(orgId: string) {
            const [membership] = await c.var.db
              .select()
              .from(member)
              .where(and(eq(member.userId, userId!), eq(member.organizationId, orgId)))
              .limit(1);
            if (!membership)
              throw new HTTPException(404, { message: "Workspace not found or access revoked." });
            return orgId;
          }
          // Inspect every message, including legacy JSON-RPC batches, before SDK dispatch:
          // the SDK would turn scope errors into tool results and dispatch batches unmetered.
          let parsed: unknown;
          try {
            parsed = await request.clone().json();
          } catch {
            return rpcError(null, -32700, "Parse error: send a JSON-RPC message as JSON.", 400);
          }
          const messages = (Array.isArray(parsed) ? parsed : [parsed]).filter(
            (message): message is RpcMessage => typeof message === "object" && message !== null,
          );
          const replyId = Array.isArray(parsed) ? null : (messages[0]?.id ?? null);
          const calls = messages
            .filter((message) => message.method === "tools/call")
            .map((message) => message.params?.name)
            .filter(isTool);
          // Ask for every approved permission plus the missing one, so re-consent keeps the rest.
          const stepUp = (tool: AgentToolName) => [
            ...new Set([...granted, AGENT_TOOL_POLICY[tool].scopes[0]!]),
          ];
          // ChatGPT shows its account-linking prompt only for this result shape (ADR 0170).
          const stepUpResult = (tool: AgentToolName): ToolResult => {
            const needed = AGENT_TOOL_POLICY[tool].scopes;
            return {
              isError: true,
              _meta: {
                "mcp/www_authenticate": [
                  `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp", error="insufficient_scope", scope="${stepUp(tool).join(" ")}", error_description="This connection needs the ${needed[0]} permission"`,
                ],
              },
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    error: agentToolError(
                      "mcp",
                      tool,
                      "insufficient_scope",
                      `This connection lacks the ${needed.join(" or ")} permission.`,
                    ),
                  }),
                },
              ],
            };
          };
          // A batch runs all or nothing, so one call outside the grant challenges it before
          // dispatch. A single such call gets the step-up result from its tool, which accepts
          // any arguments for this request so validation cannot answer first; the SDK still
          // encodes the result for the negotiated protocol revision.
          const denied = calls.find((name) => !agentToolAllowed(name, scopes));
          if (denied && Array.isArray(parsed)) throw createInsufficientScopeError(stepUp(denied));
          // Charge every write separately, keyed by account: hosted MCP clients share egress IPs.
          for (const name of calls) {
            if (!AGENT_TOOL_POLICY[name].write || !agentToolAllowed(name, scopes)) continue;
            const { success } = await c.env.AUTH_RATE_LIMITER.limit({
              key: `agent-write:${userId}`,
            });
            if (!success) {
              c.var.event.set({ rateLimited: "agent-write" });
              return rpcError(
                replyId,
                -32000,
                `Too many writes. Retry after ${WRITE_RETRY_AFTER_SECONDS} seconds.`,
                429,
                { "Retry-After": String(WRITE_RETRY_AFTER_SECONDS) },
              );
            }
          }
          const descriptions = agentToolDescriptions("mcp");
          const failure = (tool: AgentToolName, error: unknown) => {
            const status =
              error instanceof HTTPException
                ? error.status
                : error instanceof UnconfirmedDraftError
                  ? ("unknown_outcome" as const)
                  : 500;
            if (status === 500)
              c.var.log.error("agent.tool_failed", {
                tool,
                errorName: error instanceof Error ? error.name : typeof error,
              });
            return agentToolError(
              "mcp",
              tool,
              status,
              status === 500 ? "Something went wrong." : (error as Error).message,
            );
          };
          // Loaded per request rather than at isolate start: the SDK is ~0.5 MB the Worker
          // would otherwise parse for every cold request, MCP or not.
          const [{ createMcpHandler, McpServer }, { mcpAppToolMeta, registerMcpAppViews }] =
            await Promise.all([
              import("@modelcontextprotocol/server"),
              import("../mcp-app-views.ts"),
            ]);
          const transport = createMcpHandler(
            () => {
              const server = new McpServer(
                { name: "resynapse-mail", title: "ReSynapse Mail", version: "0.7.0" },
                { instructions: agentInstructions("mcp") },
              );
              registerMcpAppViews(server, origin);
              // Handlers catch their own failures; the SDK only reports argument and output
              // validation here. Keep those in the same JSON shape (agent-experience test).
              (
                server as unknown as { createToolError(message: string): ToolResult }
              ).createToolError = (message) => ({
                isError: true,
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      error: message.startsWith("Input validation error")
                        ? {
                            code: "invalid_request",
                            message,
                            retryable: false,
                            next: "Correct the arguments to match the tool's input schema.",
                          }
                        : {
                            code: "internal_error",
                            message: "Something went wrong.",
                            retryable: false,
                          },
                    }),
                  },
                ],
              });
              function register<S extends z.ZodType>(
                name: AgentToolName,
                config: {
                  inputSchema: S;
                  outputSchema: z.ZodType;
                  _meta?: Record<string, unknown>;
                },
                handler: (input: z.output<S>) => Promise<ToolResult>,
              ) {
                const policy: AgentToolPolicy = AGENT_TOOL_POLICY[name];
                server.registerTool(
                  name,
                  {
                    ...config,
                    ...(name === denied ? { inputSchema: z.looseObject({}) } : {}),
                    title: policy.title,
                    description: descriptions[name],
                    annotations: {
                      title: policy.title,
                      readOnlyHint: !policy.write,
                      destructiveHint: Boolean(policy.destructive),
                      idempotentHint: !policy.write || Boolean(policy.idempotent),
                      openWorldHint: false,
                    },
                    _meta: {
                      ...config._meta,
                      ...mcpAppToolMeta(name),
                      securitySchemes: policy.scopes.map((scope) => ({
                        type: "oauth2",
                        scopes: [scope],
                      })),
                    },
                  },
                  (async (input: z.output<S>): Promise<ToolResult> => {
                    if (!agentToolAllowed(name, scopes)) return stepUpResult(name);
                    try {
                      return await handler(input);
                    } catch (error) {
                      return {
                        isError: true,
                        content: [
                          { type: "text", text: JSON.stringify({ error: failure(name, error) }) },
                        ],
                      };
                    }
                  }) as never,
                );
              }
              register(
                "get_profile",
                {
                  inputSchema: z.object({}),
                  outputSchema: z.object({
                    id: z.string(),
                    name: z.string(),
                    email: z.string(),
                  }),
                  _meta: { "openai/profile": true },
                },
                async () => {
                  const [profile] = await c.var.db
                    .select({ id: user.id, name: user.name, email: user.email })
                    .from(user)
                    .where(eq(user.id, userId))
                    .limit(1);
                  if (!profile) throw new HTTPException(404, { message: "Profile unavailable." });
                  return result(profile);
                },
              );
              register(
                "list_workspaces",
                {
                  inputSchema: z.object({}),
                  outputSchema: z.object({
                    workspaces: z.array(
                      z.object({
                        id: z.string(),
                        name: z.string(),
                        url: z.url(),
                      }),
                    ),
                  }),
                },
                async () => {
                  const rows = await c.var.db
                    .select({ id: organization.id, name: organization.name })
                    .from(member)
                    .innerJoin(organization, eq(member.organizationId, organization.id))
                    .where(eq(member.userId, userId));
                  return result({
                    workspaces: rows.map((row) => ({
                      ...row,
                      url: origin + appPath(row.id),
                    })),
                  });
                },
              );
              register(
                "list_mailboxes",
                {
                  inputSchema: workspaceInput,
                  outputSchema: z.object({ mailboxes: z.array(mailboxSchema) }),
                },
                async ({ organizationId }) => {
                  await workspace(organizationId);
                  return result({
                    mailboxes: (
                      await c.var.db
                        .select()
                        .from(mailbox)
                        .where(eq(mailbox.organizationId, organizationId))
                    ).map((row) => mailboxSchema.parse(row)),
                  });
                },
              );
              register(
                "search_emails",
                {
                  inputSchema: workspaceInput.extend(agentMailSearchInput.shape),
                  outputSchema: agentMailPage,
                },
                async ({ organizationId, ...filters }) => {
                  await workspace(organizationId);
                  return result(
                    await searchMailSummaries(
                      c.var.db,
                      organizationId,
                      agentMailQuery(filters),
                      origin,
                    ),
                  );
                },
              );
              register(
                "read_email",
                {
                  inputSchema: workspaceInput.extend(agentIdInput.shape),
                  outputSchema: z.object({ message: linkedMailSchema }),
                },
                async ({ organizationId, id }) => {
                  await workspace(organizationId);
                  return result({
                    message: mailResult(
                      mailSchema.parse(
                        await hydrateMailHeaders(
                          c.env,
                          await ownedMail(c.var.db, organizationId, id),
                        ),
                      ),
                      organizationId,
                      origin,
                    ),
                  });
                },
              );
              register(
                "read_conversation",
                {
                  inputSchema: workspaceInput.extend(agentConversationInput.shape),
                  outputSchema: agentConversationPage,
                },
                async ({ organizationId, id, cursor }) => {
                  await workspace(organizationId);
                  const page = await readConversation(c.var.db, organizationId, id, cursor);
                  return result({
                    ...page,
                    messages: page.messages.map((message) =>
                      mailResult(mailSchema.parse(message), organizationId, origin),
                    ),
                  });
                },
              );
              const messageUrl = (organizationId: string, id: string) =>
                origin + appPath(organizationId, "mail", id);
              register(
                "list_email_files",
                {
                  inputSchema: agentIdInput.extend(workspaceInput.shape),
                  outputSchema: agentFileList,
                },
                async ({ organizationId, id }) => {
                  await workspace(organizationId);
                  return result({
                    attachments: (await attachmentRows(c.env, organizationId, id)).map((row) =>
                      attachmentSchema.parse(row),
                    ),
                    url: messageUrl(organizationId, id),
                  });
                },
              );
              register(
                "read_email_file",
                {
                  inputSchema: agentFileInput.extend(workspaceInput.shape),
                  outputSchema: agentFileReceipt,
                },
                async ({ organizationId, id, attachmentId }) => {
                  await workspace(organizationId);
                  const row = (await attachmentRows(c.env, organizationId, id)).find(
                    (item) => item.id === attachmentId,
                  );
                  if (!row) throw new HTTPException(404, { message: "Attachment not found." });
                  // Many clients drop binary embedded resources, so every read also gets a
                  // short-lived link that works for any size (ADR 0261).
                  const link = await agentFileLinkPath(c.env, {
                    userId,
                    sessionId: sessionId!,
                    grantId: grant.id,
                    organizationId,
                    mailId: id,
                    attachmentId,
                  });
                  if (!link)
                    throw new HTTPException(503, { message: "File links are not configured." });
                  // Embed only small files, decided from stored metadata before reading bytes.
                  const embedded = row.size <= MAX_AGENT_FILE_BYTES;
                  const receipt = {
                    attachment: attachmentSchema.parse(row),
                    url: messageUrl(organizationId, id),
                    download: { url: origin + link.path, expiresAt: link.expiresAt.toISOString() },
                    embedded,
                  };
                  if (!embedded) return result(receipt);
                  // Bytes travel once, as an embedded resource, rather than inside JSON text.
                  return {
                    content: [
                      { type: "text", text: JSON.stringify(receipt) },
                      {
                        type: "resource",
                        resource: {
                          uri: `${receipt.url}&attachment=${encodeURIComponent(attachmentId)}`,
                          mimeType: receipt.attachment.type || "application/octet-stream",
                          blob: encodeFile(await attachmentBytes(c.env, row)),
                        },
                      },
                    ],
                    structuredContent: receipt,
                  };
                },
              );
              register(
                "list_categories",
                {
                  inputSchema: workspaceInput,
                  outputSchema: z.object({ categories: z.array(categorySchema) }),
                },
                async ({ organizationId }) => {
                  await workspace(organizationId);
                  return result({
                    categories: (
                      await c.var.db
                        .select()
                        .from(category)
                        .where(eq(category.organizationId, organizationId))
                    ).map((row) => categorySchema.parse(row)),
                  });
                },
              );
              const draftActor: DraftActor = {
                kind: "mcp",
                clientId,
                grantId: grant.id,
                scopes,
              };
              register(
                "create_draft",
                {
                  inputSchema: agentDraftCreateInput.extend(workspaceInput.shape),
                  outputSchema: z.object({ operation: agentDraftReceipt }),
                },
                ({ organizationId, ...body }) =>
                  safeAgentDraftTool(c, async () => {
                    await workspace(organizationId);
                    return result({
                      operation: await stageDraftOperation(
                        c,
                        draftActor,
                        organizationId,
                        "create",
                        body,
                      ),
                    });
                  }),
              );
              register(
                "forward_message",
                {
                  inputSchema: agentForwardInput.extend(workspaceInput.shape),
                  outputSchema: agentForwardReceipt,
                },
                ({ organizationId, ...input }) =>
                  safeAgentDraftTool(c, async () => {
                    await workspace(organizationId);
                    const forwarded = await stageForwardDraft(c, draftActor, organizationId, input);
                    c.var.event.set({ agentForwardFiles: forwarded.attachments.copied });
                    return result(forwarded);
                  }),
              );
              register(
                "get_draft_operation",
                {
                  inputSchema: agentDraftOperationInput.extend(workspaceInput.shape),
                  outputSchema: z.object({ operation: agentDraftReceipt }),
                },
                ({ organizationId, requestId }) =>
                  safeAgentDraftTool(c, async () => {
                    await workspace(organizationId);
                    return result({
                      operation: await findAgentDraftOperation(
                        c,
                        draftActor,
                        organizationId,
                        requestId,
                      ),
                    });
                  }),
              );
              const mutation = (message: unknown, organizationId: string) =>
                agentMailMutation.parse(
                  mailResult(mailSchema.parse(message), organizationId, origin),
                );
              register(
                "update_email",
                {
                  inputSchema: agentUpdateMailInput.extend(workspaceInput.shape),
                  outputSchema: z.object({ message: agentMailMutation }),
                },
                async ({ organizationId, id, changes }) => {
                  await workspace(organizationId);
                  return result({
                    message: mutation(
                      await updateMessage(c.var.db, organizationId, id, changes),
                      organizationId,
                    ),
                  });
                },
              );
              register(
                "update_emails",
                {
                  inputSchema: agentBulkUpdateMailInput.extend(workspaceInput.shape),
                  outputSchema: agentBulkMailResult,
                },
                async ({ organizationId, ids, changes }) => {
                  await workspace(organizationId);
                  // Each conditional update stands alone; one stale message never blocks the rest.
                  const results = [];
                  for (const id of ids) {
                    try {
                      results.push({
                        id,
                        ok: true as const,
                        message: mutation(
                          await updateMessage(c.var.db, organizationId, id, changes),
                          organizationId,
                        ),
                      });
                    } catch (error) {
                      results.push({
                        id,
                        ok: false as const,
                        error: failure("update_emails", error),
                      });
                    }
                  }
                  return result({ results });
                },
              );
              register(
                "restore_email",
                {
                  inputSchema: agentIdInput.extend(workspaceInput.shape),
                  outputSchema: z.object({ message: agentMailMutation }),
                },
                async ({ organizationId, id }) => {
                  await workspace(organizationId);
                  return result({
                    message: mutation(
                      await restoreMessage(c.var.db, organizationId, id),
                      organizationId,
                    ),
                  });
                },
              );
              register(
                "classify_email",
                {
                  inputSchema: agentClassifyInput.extend(workspaceInput.shape),
                  outputSchema: z.object({ message: agentMailMutation }),
                },
                async ({ organizationId, id, model }) => {
                  await workspace(organizationId);
                  return result({
                    message: mutation(
                      await classifyMessage(c.var.db, c.env, organizationId, id, model),
                      organizationId,
                    ),
                  });
                },
              );
              register(
                "edit_draft",
                {
                  inputSchema: agentDraftEditInput.extend(workspaceInput.shape),
                  outputSchema: z.object({ operation: agentDraftReceipt }),
                },
                ({ organizationId, ...body }) =>
                  safeAgentDraftTool(c, async () => {
                    await workspace(organizationId);
                    return result({
                      operation: await stageDraftOperation(
                        c,
                        draftActor,
                        organizationId,
                        "edit",
                        body,
                      ),
                    });
                  }),
              );
              register(
                "create_category",
                {
                  inputSchema: categoryInput.extend(workspaceInput.shape),
                  outputSchema: z.object({ category: categorySchema }),
                },
                async ({ organizationId, ...body }) => {
                  await workspace(organizationId);
                  return result({
                    category: categorySchema.parse(
                      await addCategory(c.var.db, organizationId, body),
                    ),
                  });
                },
              );
              register(
                "edit_category",
                {
                  inputSchema: categoryInput.extend({
                    ...workspaceInput.shape,
                    id: z.string().min(1).max(64).describe("Category id from the category list."),
                  }),
                  outputSchema: z.object({ category: categorySchema }),
                },
                async ({ organizationId, id, ...body }) => {
                  await workspace(organizationId);
                  return result({
                    category: categorySchema.parse(
                      await editCategory(c.var.db, organizationId, id, body),
                    ),
                  });
                },
              );
              register(
                "remove_category",
                {
                  inputSchema: workspaceInput.extend({
                    id: z.string().min(1).max(64).describe("Category id from the category list."),
                  }),
                  outputSchema: z.object({ deleted: z.literal(true) }),
                },
                async ({ organizationId, id }) => {
                  await workspace(organizationId);
                  await removeCategory(c.var.db, organizationId, id, c.env);
                  return result({ deleted: true });
                },
              );
              const eventId = z.object({
                id: z.string().min(1).max(64).describe("Event id from the event list."),
              });
              register(
                "list_calendars",
                {
                  inputSchema: workspaceInput,
                  outputSchema: z.object({ calendars: z.array(calendarSchema) }),
                },
                async ({ organizationId }) => {
                  await workspace(organizationId);
                  return result({
                    calendars: await listCalendars(c.var.db, organizationId, userId),
                  });
                },
              );
              register(
                "list_events",
                {
                  inputSchema: eventQuery.and(workspaceInput),
                  outputSchema: agentEventPage,
                },
                async ({ organizationId, ...query }) => {
                  await workspace(organizationId);
                  const page = await searchEvents(c.var.db, organizationId, query);
                  return result({
                    ...page,
                    events: page.events.map((event) => eventResult(event, organizationId, origin)),
                  });
                },
              );
              register(
                "read_event",
                {
                  inputSchema: workspaceInput.extend(eventId.shape),
                  outputSchema: z.object({ event: linkedEventSchema }),
                },
                async ({ organizationId, id }) => {
                  await workspace(organizationId);
                  return result({
                    event: eventResult(
                      eventSchema.parse(await readEvent(c.var.db, organizationId, id)),
                      organizationId,
                      origin,
                    ),
                  });
                },
              );
              register(
                "create_event",
                {
                  inputSchema: eventInput.and(workspaceInput),
                  outputSchema: z.object({ event: linkedEventSchema }),
                },
                async ({ organizationId, ...body }) => {
                  await workspace(organizationId);
                  return result({
                    event: eventResult(
                      eventSchema.parse(await addEvent(c.var.db, organizationId, body)),
                      organizationId,
                      origin,
                    ),
                  });
                },
              );
              register(
                "edit_event",
                {
                  inputSchema: eventEditInput.and(workspaceInput).and(eventId),
                  outputSchema: z.object({ event: linkedEventSchema }),
                },
                async ({ organizationId, id, ...body }) => {
                  await workspace(organizationId);
                  return result({
                    event: eventResult(
                      eventSchema.parse(await editEvent(c.var.db, organizationId, id, body)),
                      organizationId,
                      origin,
                    ),
                  });
                },
              );
              register(
                "remove_event",
                {
                  inputSchema: workspaceInput.extend(eventId.shape).extend({
                    scope: eventScope
                      .optional()
                      .describe(
                        "For one occurrence of a repeating event: this (default), following or all.",
                      ),
                  }),
                  outputSchema: z.object({ deleted: z.literal(true) }),
                },
                async ({ organizationId, id, scope }) => {
                  await workspace(organizationId);
                  await removeEvent(c.var.db, organizationId, id, c.env, scope);
                  return result({ deleted: true });
                },
              );
              return server;
            },
            { legacy: "stateless" },
          );
          return transport.fetch(request);
        },
        {
          resource: `${origin}/api/mcp`,
          // Read the signing keys in process. The default fetches `/api/auth/jwks` over HTTP,
          // and a Worker's request to its own hostname fails in production, which answered
          // every agent call with 500 and logged "Jwks failed" with no URL or status.
          // The verifier accepts a loader here; only its type says string. It reads a
          // TypeError as "no token" (401), so a broken loader is rethrown as a plain error.
          jwksUrl: (() =>
            loadSigningKeys(
              c.env.DB,
              () => c.var.auth.api.getJwks(),
              c.var.log,
            )) as unknown as string,
        },
      )(c.req.raw);
    },
  );
}
