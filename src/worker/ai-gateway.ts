import type { AppBindings } from "./env.ts";

export type AiRunOptions = {
  gateway?: { id: string; skipCache: boolean; collectLog: boolean };
};

/** Routes Workers AI through the environment's AI Gateway for usage analytics
 * and limits. Prompts carry mail content, so the gateway never logs or caches
 * them (docs/ai-chat.md); the gateway itself is created with both off too. */
export function aiRunOptions(env: Pick<AppBindings, "AI_GATEWAY_ID">): AiRunOptions {
  const id = env.AI_GATEWAY_ID?.trim();
  return id ? { gateway: { id, skipCache: true, collectLog: false } } : {};
}
