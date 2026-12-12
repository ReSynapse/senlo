import {
  createCredentialVault,
  validCredentialToken,
  type CredentialContext,
} from "./credential-vault.ts";
import type { AppBindings } from "./env.ts";

export type NotionCredentialContext = CredentialContext<"access" | "refresh">;
export class NotionCredentialError extends Error {
  constructor() {
    super("Notion credentials are unavailable. Reconnect the workspace.");
  }
}
export const validNotionToken = validCredentialToken;

/** `keyRing` is `NOTION_TOKEN_KEY`: one base64 32-byte key or a versioned ring. */
export function createNotionCredentialVault(
  env: Pick<AppBindings, "SERVICE_MODE">,
  keyRing: string,
) {
  return createCredentialVault(env, keyRing, {
    label: "senlo-notion-credential-v1",
    kinds: ["access", "refresh"] as const,
    error: () => new NotionCredentialError(),
  });
}
