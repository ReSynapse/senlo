import type { Context } from "hono";
import type { AppEnv } from "./env.ts";
import { withPrivateAdminResponseAuthority } from "./private-admin-response.ts";

/** Export generation may await database or object reads after admission. Keep
 * the result private until the exact request and workspace authority are live.
 * This is a response fence, not a new proof, membership or factor grant. */
export async function withMailExportResponseAuthority<T>(
  c: Context<AppEnv>,
  generate: () => Promise<T>,
): Promise<T> {
  return withPrivateAdminResponseAuthority(c, generate, {
    entry: "Refresh before exporting.",
    changed: "Export authority changed. Refresh before exporting.",
  });
}
