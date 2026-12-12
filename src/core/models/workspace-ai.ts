import { createModel, effect, signal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import { getWorkspaceAi, putWorkspaceAi, type WorkspaceAi } from "../contracts/workspace-ai.ts";

/**
 * The workspace switch for AI processing of mail (ADR 0176). Each load is
 * bound to one workspace; a reply for an earlier workspace is discarded, and a
 * save names the workspace the person reviewed.
 */
export const WorkspaceAiModel = createModel((api: ApiClient) => {
  const setting = signal<WorkspaceAi | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
  let workspace: string | null = null;
  let inflight: AbortController | null = null;
  effect(() => () => inflight?.abort());

  async function load(organizationId: string | null) {
    inflight?.abort();
    workspace = organizationId;
    setting.value = null;
    error.value = null;
    if (!organizationId) return;
    const controller = new AbortController();
    inflight = controller;
    try {
      const result = await api.call(getWorkspaceAi, { signal: controller.signal });
      if (controller.signal.aborted || workspace !== organizationId) return;
      if (result.organizationId === organizationId) setting.value = result;
    } catch (caught) {
      if (!controller.signal.aborted) error.value = errorMessage(caught);
    }
  }

  async function set(mailAi: boolean) {
    const reviewed = setting.peek();
    if (!reviewed || busy.peek()) return false;
    busy.value = true;
    error.value = null;
    try {
      const result = await api.call(putWorkspaceAi, {
        body: { organizationId: reviewed.organizationId, mailAi },
      });
      if (workspace === reviewed.organizationId) setting.value = result;
      return true;
    } catch (caught) {
      if (workspace === reviewed.organizationId) error.value = errorMessage(caught);
      return false;
    } finally {
      busy.value = false;
    }
  }

  return { setting, busy, error, load, set };
});
