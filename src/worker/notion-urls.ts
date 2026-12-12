import { HTTPException } from "hono/http-exception";
import type { AppBindings } from "./env.ts";

/** Hosted links use installation configuration; only local development may
 * derive the origin from its actual server request. Never mutate live bindings. */
export function notionAppOrigin(
  env: Pick<AppBindings, "APP_URL" | "APP_ENV">,
  requestOrigin?: string,
) {
  try {
    const url = new URL(env.APP_URL || (env.APP_ENV === "development" ? requestOrigin! : ""));
    if (
      url.username ||
      url.password ||
      (url.protocol !== "https:" && !(env.APP_ENV === "development" && url.protocol === "http:"))
    )
      throw new Error();
    return url.origin;
  } catch {
    throw new HTTPException(503, {
      message: "Notion application URL is unavailable on this installation.",
    });
  }
}
