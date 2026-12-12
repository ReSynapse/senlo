import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

/** Whether this workspace sends mail content to AI (ADR 0176). On by default. */
export const workspaceAiSchema = z.strictObject({
  organizationId: z.string(),
  mailAi: z.boolean(),
  canChange: z.boolean(),
});
export type WorkspaceAi = z.output<typeof workspaceAiSchema>;

export const getWorkspaceAi = defineEndpoint({
  method: "GET",
  path: "/api/workspace-ai",
  response: workspaceAiSchema,
});

/** The workspace ID pins the reviewed workspace; membership remains authority. */
export const putWorkspaceAiInput = z.strictObject({
  organizationId: z.string().min(1).max(64),
  mailAi: z.boolean(),
});

export const putWorkspaceAi = defineEndpoint({
  method: "PUT",
  path: "/api/workspace-ai",
  body: putWorkspaceAiInput,
  response: workspaceAiSchema,
});
