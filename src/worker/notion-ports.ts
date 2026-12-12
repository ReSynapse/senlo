import { HTTPException } from "hono/http-exception";
import { sharesKeyMaterial } from "./key-ring.ts";
import { createNotionCredentialVault } from "./notion-credentials.ts";
import { createNotionOAuthProvider } from "./notion-oauth-provider.ts";
import { createNotionProvider } from "./notion-provider.ts";
import { capturedNotionMode, capturedNotionPorts } from "./notion-captured.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { NotionConnectionPorts } from "./notion-connection.ts";
import type { AppBindings } from "./env.ts";
import { notionAppOrigin } from "./notion-urls.ts";

export type NotionConnectionFactory = (env: AppBindings) => NotionConnectionPorts | null;
export function notionConfigured(env: AppBindings, factory?: NotionConnectionFactory) {
  assertLiveService(env);
  if (env.NOTION_PROVIDER_MODE && !["notion", "captured"].includes(env.NOTION_PROVIDER_MODE))
    return false;
  if (env.NOTION_PROVIDER_MODE === "captured") return capturedNotionMode(env);
  return Boolean(
    factory || (env.NOTION_CLIENT_ID && env.NOTION_CLIENT_SECRET && env.NOTION_TOKEN_KEY),
  );
}
function defaultPorts(env: AppBindings, requestOrigin?: string): NotionConnectionPorts | null {
  assertLiveService(env);
  if (env.NOTION_PROVIDER_MODE === "captured") return capturedNotionPorts(env);
  if (!env.NOTION_CLIENT_ID || !env.NOTION_CLIENT_SECRET || !env.NOTION_TOKEN_KEY) return null;
  if (sharesKeyMaterial(env.NOTION_TOKEN_KEY, env.BETTER_AUTH_SECRET))
    throw new Error("Independent Notion key required.");
  return {
    provider: createNotionProvider(env),
    oauth: createNotionOAuthProvider(env, {
      clientId: env.NOTION_CLIENT_ID,
      clientSecret: env.NOTION_CLIENT_SECRET,
      redirectUri: new URL("/api/notion/callback", notionAppOrigin(env, requestOrigin)).href,
      allowLocalRedirect: env.APP_ENV === "development",
    }),
    vault: createNotionCredentialVault(env, env.NOTION_TOKEN_KEY),
  };
}
/** Call only after current server authority is verified. The extra wrappers
 * guard injected ports and retained methods at every invocation and completion.
 */
export function notionConnectionPorts(
  env: AppBindings,
  factory?: NotionConnectionFactory,
  requestOrigin?: string,
): NotionConnectionPorts {
  assertLiveService(env);
  if (
    (env.NOTION_PROVIDER_MODE === "captured" && !capturedNotionMode(env)) ||
    (env.NOTION_PROVIDER_MODE && !["notion", "captured"].includes(env.NOTION_PROVIDER_MODE))
  )
    throw new HTTPException(503, {
      message: "Notion provider mode is unavailable on this installation.",
    });
  let ports: NotionConnectionPorts | null;
  try {
    ports = factory ? factory(env) : defaultPorts(env, requestOrigin);
  } catch {
    assertLiveService(env);
    throw new HTTPException(503, {
      message: "Notion connection is unavailable on this installation.",
    });
  }
  assertLiveService(env);
  if (!ports)
    throw new HTTPException(503, {
      message: "Notion connection is unavailable on this installation.",
    });
  const captured = ports;
  const guarded =
    <A extends unknown[], R>(method: (...args: A) => Promise<R>) =>
    async (...args: A) => {
      assertLiveService(env);
      await env.securityDispatch?.();
      const result = await method(...args);
      assertLiveService(env);
      return result;
    };
  return {
    ...(captured.provider
      ? {
          provider: {
            ...(captured.provider.dataSources
              ? { dataSources: guarded(captured.provider.dataSources) }
              : {}),
            ...(captured.provider.person ? { person: guarded(captured.provider.person) } : {}),
            ...(captured.provider.peopleChoices
              ? { peopleChoices: guarded(captured.provider.peopleChoices) }
              : {}),
            ...(captured.provider.project ? { project: guarded(captured.provider.project) } : {}),
            ...(captured.provider.projectChoices
              ? { projectChoices: guarded(captured.provider.projectChoices) }
              : {}),
            async dataSource(...args) {
              assertLiveService(env);
              await env.securityDispatch?.();
              const result = await captured.provider!.dataSource(...args);
              assertLiveService(env);
              return result;
            },
            async createTask(...args) {
              assertLiveService(env);
              await env.securityDispatch?.();
              const result = await captured.provider!.createTask(...args);
              assertLiveService(env);
              return result;
            },
            async findTask(...args) {
              assertLiveService(env);
              await env.securityDispatch?.();
              const result = await captured.provider!.findTask(...args);
              assertLiveService(env);
              return result;
            },
          },
        }
      : {}),
    oauth: {
      authorizeUrl(state) {
        assertLiveService(env);
        const result = captured.oauth.authorizeUrl(state);
        assertLiveService(env);
        return result;
      },
      async exchange(code, signal) {
        assertLiveService(env);
        await env.securityDispatch?.();
        const result = await captured.oauth.exchange(code, signal);
        assertLiveService(env);
        return result;
      },
      async refresh(token, signal) {
        assertLiveService(env);
        await env.securityDispatch?.();
        const result = await captured.oauth.refresh(token, signal);
        assertLiveService(env);
        return result;
      },
    },
    vault: {
      async seal(token, context) {
        assertLiveService(env);
        await env.securityDispatch?.();
        const result = await captured.vault.seal(token, context);
        assertLiveService(env);
        return result;
      },
      async open(ciphertext, context) {
        assertLiveService(env);
        await env.securityDispatch?.();
        const result = await captured.vault.open(ciphertext, context);
        assertLiveService(env);
        return result;
      },
    },
  };
}
