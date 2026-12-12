import { z } from "zod";
import { notionId } from "../core/contracts/notion-types.ts";
import { validNotionToken } from "./notion-credentials.ts";
import { createNotionHttp, NotionProviderError, type NotionHttpOptions } from "./notion-http.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";

type Mode = Pick<AppBindings, "SERVICE_MODE"> & Partial<Pick<AppBindings, "APP_ENV">>;
export interface NotionOAuthConfiguration {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Local loopback testing only; also requires APP_ENV=development. */
  allowLocalRedirect?: boolean;
}
export interface NotionGrant {
  accessToken: string;
  /** Nullable per current API schema. Never keep a previous refresh token when
   * a new grant/rotation explicitly returns null. Reconnect after access refusal. */
  refreshToken: string | null;
  workspaceId: string;
  workspaceName: string;
  botId: string;
}
export class NotionOAuthConfigurationError extends Error {
  constructor() {
    super("Notion connection is unavailable on this installation.");
  }
}
const token = z.string().refine(validNotionToken);
const grantSchema = z.object({
  access_token: token,
  refresh_token: token.nullable(),
  token_type: z.literal("bearer"),
  bot_id: notionId,
  workspace_id: notionId,
  workspace_name: z.string().max(2000).nullable(),
});
const standardError = z.object({
  object: z.literal("error"),
  status: z.number().int(),
  code: z.string().max(100),
});
const oauthError = z.object({ error: z.string().max(100) });
const refused: Readonly<Record<number, readonly string[]>> = {
  400: [
    "invalid_request",
    "invalid_grant",
    "unauthorized_client",
    "unsupported_grant_type",
    "invalid_scope",
  ],
  401: ["invalid_client"],
  403: ["test_env_error"],
  429: ["rate_limited"],
};
function configuration(input: NotionOAuthConfiguration) {
  const id = notionId.safeParse(input.clientId);
  let uri: URL;
  try {
    uri = new URL(input.redirectUri);
  } catch {
    throw new NotionOAuthConfigurationError();
  }
  const local =
    input.allowLocalRedirect === true &&
    uri.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(uri.hostname);
  if (
    !id.success ||
    !validNotionToken(input.clientSecret) ||
    input.redirectUri.length > 2048 ||
    (uri.protocol !== "https:" && !local) ||
    uri.username ||
    uri.password ||
    uri.search ||
    uri.hash
  )
    throw new NotionOAuthConfigurationError();
  return { clientId: id.data, clientSecret: input.clientSecret, redirectUri: uri.href };
}

/** OAuth token exchange/rotation only. The caller must first durably claim a
 * single-use exchange or refresh lease and publish/reconcile its result. There
 * is no automatic exchange, refresh, retry, storage, or unconfigured fallback.
 */
export function createNotionOAuthProvider(
  env: Mode,
  input: NotionOAuthConfiguration,
  options: NotionHttpOptions = {},
) {
  assertLiveService(env);
  const config = configuration({
    ...input,
    allowLocalRedirect: input.allowLocalRedirect === true && env.APP_ENV === "development",
  });
  const http = createNotionHttp(env, options);
  const authorization = `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(`${config.clientId}:${config.clientSecret}`)))}`;
  async function exchange(body: unknown, signal?: AbortSignal): Promise<NotionGrant> {
    assertLiveService(env);
    const response = await http("/oauth/token", authorization, body, signal);
    assertLiveService(env);
    if (response.status !== 200) {
      const standard = standardError.safeParse(response.value),
        oauth = oauthError.safeParse(response.value);
      const code =
        standard.success && standard.data.status === response.status
          ? standard.data.code
          : oauth.success
            ? oauth.data.error
            : null;
      const definite = code !== null && Boolean(refused[response.status]?.includes(code));
      throw new NotionProviderError(
        response.status === 429
          ? "provider_rate_limit"
          : definite
            ? "provider_auth"
            : "provider_unavailable",
        definite,
      );
    }
    const result = grantSchema.safeParse(response.value);
    if (!result.success) throw new NotionProviderError("ambiguous_receipt", false);
    return {
      accessToken: result.data.access_token,
      refreshToken: result.data.refresh_token,
      workspaceId: result.data.workspace_id,
      workspaceName: result.data.workspace_name?.slice(0, 200) || "Notion workspace",
      botId: result.data.bot_id,
    };
  }
  return {
    authorizeUrl(state: string): string {
      assertLiveService(env);
      if (!/^[A-Za-z0-9_-]{32,256}$/.test(state)) throw new NotionOAuthConfigurationError();
      const url = new URL("https://api.notion.com/v1/oauth/authorize");
      url.search = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        response_type: "code",
        owner: "user",
        state,
      }).toString();
      return url.href;
    },
    async exchange(code: string, signal?: AbortSignal): Promise<NotionGrant> {
      assertLiveService(env);
      if (!validNotionToken(code) || code.length > 2048)
        throw new NotionProviderError("provider_auth", true);
      return exchange(
        { grant_type: "authorization_code", code, redirect_uri: config.redirectUri },
        signal,
      );
    },
    async refresh(refreshToken: string, signal?: AbortSignal): Promise<NotionGrant> {
      assertLiveService(env);
      if (!validNotionToken(refreshToken)) throw new NotionProviderError("provider_auth", true);
      return exchange({ grant_type: "refresh_token", refresh_token: refreshToken }, signal);
    },
  };
}
export type NotionOAuthProvider = ReturnType<typeof createNotionOAuthProvider>;
