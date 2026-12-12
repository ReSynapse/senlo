import { ApiError, type ApiClient } from "../../core/api/client.ts";
import { listCalendars } from "../../core/contracts/calendars.ts";
import {
  listMailboxes,
  listCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  categoryInput,
  getMail,
  updateMail,
  restoreMail,
  classifyMail,
  listEvents,
  createEvent,
  getEvent,
  updateEvent,
  deleteEvent,
  eventEditInput,
  eventScope,
  eventQuery,
  eventInput,
} from "../../core/contracts/mail.ts";
import {
  agentDraftCreateInput,
  agentDraftEditInput,
  agentDraftOperationInput,
  stageAgentDraft,
  reviseAgentDraft,
  getAgentDraftOperation,
  searchAgentMail,
  agentIdInput,
  agentUpdateMailInput,
  agentBulkUpdateMailInput,
  agentClassifyInput,
  agentConversationInput,
  agentMailMutation,
  agentMailSearchInput,
  agentMailQuery,
  agentFileInput,
  MAX_AGENT_FILE_BYTES,
} from "../../core/contracts/agents.ts";
import { getMailConversation } from "../../core/contracts/mail-conversations.ts";
import { listAttachments, readAttachment } from "../../core/contracts/attachments.ts";
import { mailResult, eventResult } from "../../core/agent-results.ts";
import {
  AGENT_TOOL_POLICY,
  agentToolDescriptions,
  agentToolError,
  agentToolName,
  type AgentToolName,
} from "../../core/agent-tools.ts";
import { z } from "zod";

interface BrowserTool {
  name: string;
  title: string;
  description: string;
  inputSchema: object;
  annotations?: {
    readOnlyHint?: boolean;
    untrustedContentHint?: boolean;
    consequentialHint?: boolean;
  };
  execute(input: unknown): Promise<unknown>;
}
interface ModelContext {
  registerTool(tool: BrowserTool, options: { signal: AbortSignal }): Promise<void>;
}

/** Browser support is optional; server sessions and membership remain authority. */
export function registerWebMCP(
  api: ApiClient,
  workspaceId: () => string,
  onCategoriesChanged?: () => Promise<void>,
  onCalendarChanged?: () => Promise<void>,
  onMailChanged?: () => Promise<void>,
) {
  const context = (document as Document & { modelContext?: ModelContext }).modelContext;
  if (!context) return;
  const descriptions = agentToolDescriptions("webmcp");
  const categoryEdit = categoryInput.extend({
    id: z.string().min(1).max(64).describe("Category id from the category list."),
  });
  const categoryId = z.object({
    id: z.string().min(1).max(64).describe("Category id from the category list."),
  });
  const eventId = z.object({
    id: z.string().min(1).max(64).describe("Event id from the event list."),
  });
  const eventEdit = eventEditInput.safeExtend(eventId.shape);
  const eventRemoval = eventId.extend({ scope: eventScope.optional() });
  const schema = (value: z.ZodType) => z.toJSONSchema(value, { io: "input" });
  const origin = () => window.location.origin;
  const mutation = (message: { id: string }) =>
    agentMailMutation.parse(mailResult(message, workspaceId(), origin()));
  const failure = (tool: AgentToolName, error: unknown) =>
    agentToolError(
      "webmcp",
      tool,
      error instanceof ApiError
        ? error.code === "network_error"
          ? 503
          : error.status
        : error instanceof z.ZodError
          ? 422
          : 500,
      error instanceof Error ? error.message : "Something went wrong.",
    );
  const tool = (
    name: AgentToolName,
    inputSchema: object,
    execute: (input: unknown) => Promise<unknown>,
    untrustedContentHint = true,
  ): BrowserTool & { tool: AgentToolName } => {
    const policy = AGENT_TOOL_POLICY[name];
    return {
      tool: name,
      name: agentToolName("webmcp", name),
      title: policy.title,
      description: descriptions[name],
      inputSchema,
      annotations: {
        readOnlyHint: !policy.write,
        untrustedContentHint,
        ...("destructive" in policy && policy.destructive ? { consequentialHint: true } : {}),
      },
      execute,
    };
  };
  const tools = [
    tool(
      "list_mailboxes",
      { type: "object", properties: {} },
      () => api.call(listMailboxes),
      false,
    ),
    tool("list_categories", { type: "object", properties: {} }, () => api.call(listCategories)),
    tool("create_category", schema(categoryInput), (input) =>
      api.call(createCategory, { body: categoryInput.parse(input) }),
    ),
    tool("edit_category", schema(categoryEdit), (input) => {
      const { id, ...body } = categoryEdit.parse(input);
      return api.call(updateCategory, { params: { id }, body });
    }),
    tool("remove_category", schema(categoryId), (input) =>
      api.call(deleteCategory, { params: categoryId.parse(input) }),
    ),
    tool("search_emails", schema(agentMailSearchInput), (input) =>
      api.call(searchAgentMail, { query: agentMailQuery(agentMailSearchInput.parse(input)) }),
    ),
    tool("read_email", schema(agentIdInput), async (input) => {
      const { message } = await api.call(getMail, { params: agentIdInput.parse(input) });
      return { message: mailResult(message, workspaceId(), origin()) };
    }),
    tool("read_conversation", schema(agentConversationInput), async (input) => {
      const { id, cursor } = agentConversationInput.parse(input);
      const page = await api.call(getMailConversation, {
        params: { id },
        query: cursor ? { cursor } : {},
      });
      return {
        ...page,
        messages: page.messages.map((message) => mailResult(message, workspaceId(), origin())),
      };
    }),
    tool("list_email_files", schema(agentIdInput), async (input) => {
      const { id } = agentIdInput.parse(input);
      const { attachments } = await api.call(listAttachments, { params: { id } });
      return { attachments, url: mailResult({ id }, workspaceId(), origin()).url };
    }),
    tool("read_email_file", schema(agentFileInput), async (input) => {
      const { id, attachmentId } = agentFileInput.parse(input);
      const { attachments } = await api.call(listAttachments, { params: { id } });
      const listed = attachments.find((file) => file.id === attachmentId);
      if (!listed) throw new ApiError(404, "not_found", "Attachment not found.");
      // Check listed metadata first so a large file is never downloaded into the page.
      if (listed.size > MAX_AGENT_FILE_BYTES)
        throw new ApiError(
          413,
          "payload_too_large",
          "This file is too large for an agent read. Download it from the message.",
        );
      const file = await api.call(readAttachment, { params: { id, attachmentId } });
      return { ...file, url: mailResult({ id }, workspaceId(), origin()).url };
    }),
    tool("create_draft", schema(agentDraftCreateInput), (input) =>
      api.call(stageAgentDraft, { body: agentDraftCreateInput.parse(input) }),
    ),
    tool("get_draft_operation", schema(agentDraftOperationInput), (input) =>
      api.call(getAgentDraftOperation, { params: agentDraftOperationInput.parse(input) }),
    ),
    tool("update_email", schema(agentUpdateMailInput), async (input) => {
      const { id, changes } = agentUpdateMailInput.parse(input);
      const { message } = await api.call(updateMail, { params: { id }, body: changes });
      return { message: mutation(message) };
    }),
    tool("update_emails", schema(agentBulkUpdateMailInput), async (input) => {
      const { ids, changes } = agentBulkUpdateMailInput.parse(input);
      // Each conditional update stands alone; one stale message never blocks the rest.
      const results = [];
      for (const id of ids) {
        try {
          const { message } = await api.call(updateMail, { params: { id }, body: changes });
          results.push({ id, ok: true, message: mutation(message) });
        } catch (error) {
          results.push({ id, ok: false, error: failure("update_emails", error) });
        }
      }
      return { results };
    }),
    tool("restore_email", schema(agentIdInput), async (input) => {
      const { message } = await api.call(restoreMail, { params: agentIdInput.parse(input) });
      return { message: mutation(message) };
    }),
    tool("classify_email", schema(agentClassifyInput), async (input) => {
      const { id, model } = agentClassifyInput.parse(input);
      const { message } = await api.call(classifyMail, { params: { id }, body: { model } });
      return { message: mutation(message) };
    }),
    tool("edit_draft", schema(agentDraftEditInput), (input) => {
      const { id, ...body } = agentDraftEditInput.parse(input);
      return api.call(reviseAgentDraft, { params: { id }, body });
    }),
    tool("list_calendars", { type: "object", properties: {} }, () => api.call(listCalendars)),
    tool("list_events", schema(eventQuery), async (input) => {
      const page = await api.call(listEvents, { query: eventQuery.parse(input) });
      return {
        ...page,
        events: page.events.map((event) => eventResult(event, workspaceId(), origin())),
      };
    }),
    tool("create_event", schema(eventInput), async (input) => {
      const result = await api.call(createEvent, { body: eventInput.parse(input) });
      return { event: eventResult(result.event, workspaceId(), origin()) };
    }),
    tool("read_event", schema(eventId), async (input) => {
      const { event } = await api.call(getEvent, { params: eventId.parse(input) });
      return { event: eventResult(event, workspaceId(), origin()) };
    }),
    tool("edit_event", schema(eventEdit), async (input) => {
      const { id, ...body } = eventEdit.parse(input);
      const result = await api.call(updateEvent, { params: { id }, body });
      return { event: eventResult(result.event, workspaceId(), origin()) };
    }),
    tool("remove_event", schema(eventRemoval), (input) => {
      const { id, scope } = eventRemoval.parse(input);
      return api.call(deleteEvent, { params: { id }, query: { scope } });
    }),
  ];
  const categoryTools = new Set<AgentToolName>([
    "create_category",
    "edit_category",
    "remove_category",
  ]);
  const calendarTools = new Set<AgentToolName>(["create_event", "edit_event", "remove_event"]);
  const mailTools = new Set<AgentToolName>([
    "create_draft",
    "edit_draft",
    "update_email",
    "update_emails",
    "restore_email",
    "classify_email",
  ]);
  const controller = new AbortController();
  for (const { tool: name, ...definition } of tools) {
    const execute = definition.execute;
    const changed = (): never => {
      throw new Error(
        JSON.stringify({
          error: {
            code: "conflict",
            message: "Workspace changed.",
            retryable: true,
            next: "Run the tool again in the current workspace.",
          },
        }),
      );
    };
    const guarded = {
      ...definition,
      async execute(input: unknown) {
        const workspace = workspaceId();
        if (!workspace || controller.signal.aborted)
          throw new Error(
            JSON.stringify({
              error: {
                code: "forbidden",
                message: "Open an authorized workspace before using this tool.",
                retryable: false,
              },
            }),
          );
        let data: unknown;
        try {
          data = await execute(input);
        } catch (error) {
          // The shared transport aborts requests when the workspace or session changes.
          if (error instanceof Error && error.name === "AbortError") changed();
          throw new Error(JSON.stringify({ error: failure(name, error) }));
        }
        if (controller.signal.aborted || workspace !== workspaceId()) changed();
        // Refresh only after context validation: an old workspace write must not
        // trigger reads or alter views in a newly selected workspace.
        if (categoryTools.has(name)) {
          await onCategoriesChanged?.();
          if (!controller.signal.aborted && workspace === workspaceId()) await onMailChanged?.();
        } else if (calendarTools.has(name)) {
          await onCalendarChanged?.();
        } else if (mailTools.has(name)) {
          await onMailChanged?.();
        }
        if (controller.signal.aborted || workspace !== workspaceId()) changed();
        return data;
      },
    };
    void context.registerTool(guarded, { signal: controller.signal }).catch(() => {});
  }
  return () => controller.abort();
}
