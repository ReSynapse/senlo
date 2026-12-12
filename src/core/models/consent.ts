import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import type { z } from "zod";
import { errorMessage, type ApiClient } from "../api/client.ts";
import {
  consentOAuth,
  oauthConsentDetails,
  oauthConsentDetailsSchema,
} from "../contracts/oauth.ts";
import { AGENT_SCOPE_LABELS } from "../contracts/agents.ts";

export const ConsentModel = createModel(
  (api: ApiClient, userId: ReadonlySignal<string | undefined>) => {
    const request = signal<{ clientId: string; query: string; scopes: string[] } | null>(null);
    const client = signal<z.infer<typeof oauthConsentDetailsSchema> | null>(null);
    const status = signal<"idle" | "loading" | "ready" | "error">("idle");
    const error = signal<string | null>(null),
      busy = signal(false);
    let generation = 0,
      controller: AbortController | null = null;
    effect(() => {
      const current = request.value,
        identity = userId.value;
      const version = ++generation;
      controller?.abort();
      controller = new AbortController();
      const active = controller;
      client.value = null;
      error.value = null;
      busy.value = false;
      status.value = "idle";
      if (current && identity) {
        if (!current.clientId || !current.query) {
          error.value = "This connection request is incomplete. Restart it from your client.";
          status.value = "error";
        } else {
          status.value = "loading";
          void api
            .call(oauthConsentDetails, {
              body: { oauth_query: current.query },
              signal: active.signal,
            })
            .then((result) => {
              if (active.signal.aborted || version !== generation) return;
              if (result.client_id !== current.clientId) throw new Error("Client mismatch");
              client.value = result;
              status.value = "ready";
            })
            .catch((caught) => {
              if (active.signal.aborted || version !== generation) return;
              error.value = `${errorMessage(caught)} Restart the connection from your client.`;
              status.value = "error";
            });
        }
      }
      return () => {
        generation++;
        active.abort();
        client.value = null;
        status.value = "idle";
        busy.value = false;
      };
    });
    return {
      request,
      client,
      status,
      error,
      busy,
      // The server reads scopes from the signed request, not the page's address bar.
      permissions: computed(() =>
        [...new Set(client.value?.scopes ?? [])].map((scope) => ({
          scope,
          label: AGENT_SCOPE_LABELS[scope] ?? scope,
        })),
      ),
      canDecide: computed(() => !!userId.value && status.value === "ready" && !busy.value),
      async decide(accept: boolean): Promise<string | null> {
        const current = request.peek(),
          identity = userId.peek();
        if (!current || !identity || status.peek() !== "ready" || busy.peek()) return null;
        const version = generation,
          active = controller!;
        busy.value = true;
        error.value = null;
        try {
          const result = await api.call(consentOAuth, {
            body: { accept, oauth_query: current.query },
            signal: active.signal,
          });
          if (version !== generation || active.signal.aborted || userId.peek() !== identity)
            return null;
          return result.url;
        } catch (caught) {
          if (version === generation && !active.signal.aborted)
            error.value = `${errorMessage(caught)} Restart the connection from your client.`;
          return null;
        } finally {
          if (version === generation) busy.value = false;
        }
      },
    };
  },
);
