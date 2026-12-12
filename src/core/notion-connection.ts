import { z } from "zod";
import { notionAuthorizationCode, notionOAuthNonce } from "./contracts/notion-types.ts";

export const notionReturnSchema = z.union([
  z.object({ id: z.uuid(), state: notionOAuthNonce, code: notionAuthorizationCode }).strict(),
  z
    .object({
      id: z.uuid(),
      state: notionOAuthNonce,
      error: z.enum(["access_denied", "authorization_unavailable"]),
    })
    .strict(),
]);
export type NotionReturn = z.output<typeof notionReturnSchema>;
/** Exact platform-owned return URI. Codes/nonces arrive only in the fragment;
 * callers remove it from navigation immediately and keep it in memory only. */
export function parseNotionReturn(value: string, expectedUri: string): NotionReturn | null {
  if (value.length > 8192 || expectedUri.length > 2048) return null;
  try {
    const url = new URL(value),
      expected = new URL(expectedUri);
    if (
      url.protocol !== expected.protocol ||
      url.host !== expected.host ||
      url.pathname !== expected.pathname ||
      url.username ||
      url.password ||
      url.search ||
      !url.hash
    )
      return null;
    const params = new URLSearchParams(url.hash.slice(1));
    if ([...params.keys()].some((key) => params.getAll(key).length !== 1)) return null;
    const parsed = notionReturnSchema.safeParse(Object.fromEntries(params));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
export function notionAuthorizationLabel(state: string) {
  switch (state) {
    case "pending":
      return "Waiting for Notion approval";
    case "exchanging":
      return "Finishing authorization";
    case "complete":
      return "Authorization completed";
    case "failed":
      return "Authorization was refused";
    case "expired":
      return "Authorization expired";
    case "unknown":
      return "Authorization outcome is unknown";
    default:
      return "Authorization status unavailable";
  }
}
