import { z } from "zod";

const scopeList = z.array(z.string().min(1).max(128)).max(256);

/** The SQLite auth adapter serializes arrays before Drizzle's JSON column does.
 * Direct Drizzle reads therefore return either an array or its JSON string.
 * Decode exactly that boundary; malformed grants authorize no operations.
 */
export function consentScopes(value: unknown): string[] {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  const parsed = scopeList.safeParse(value);
  return parsed.success ? parsed.data : [];
}
