import { useComputed, useModel } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { useLocation } from "preact-iso";
import { Show, For } from "@preact/signals/utils";
import { ShieldCheck } from "lucide-preact";
import { ConsentModel } from "../../core/models/consent.ts";
import { Button } from "../components/Button.tsx";
import { Alert } from "../components/Alert.tsx";
import { Card } from "../components/Card.tsx";
import { useServices } from "../services.ts";
import { Loading } from "../components/Loading.tsx";
import { usePressed } from "../lib/pressed.ts";
import { usePageTitle } from "../lib/head.ts";

export function Consent() {
  usePageTitle("Connect an app");
  const { api, session } = useServices(),
    { query, route } = useLocation();
  const userId = useComputed(() => session.user.value?.id);
  const model = useModel(() => new ConsentModel(api, userId));
  const pressed = usePressed();
  useEffect(() => {
    model.request.value = {
      clientId: query.client_id || "",
      query: window.location.search.slice(1),
      scopes: (query.scope || "").split(" ").filter(Boolean),
    };
  }, [model, query]);
  useEffect(() => {
    if (session.status.value === "signed-out") route("/sign-in" + window.location.search, true);
  }, [session.status.value, route]);
  async function decide(accept: boolean) {
    const url = await model.decide(accept);
    if (url) window.location.assign(url);
  }
  return (
    <div class="mx-auto w-full max-w-sm">
      <Card>
        <ShieldCheck size={32} class="mb-4 text-accent" aria-hidden="true" />
        <h1 class="text-xl font-semibold">Connect to ReSynapse Mail</h1>
        <Show when={() => model.status.value === "loading" || session.status.value === "unknown"}>
          <Loading label="Loading connection…" class="mt-4" />
        </Show>
        <Show when={model.client}>
          {(client) => (
            <>
              <p class="mt-4 text-lg font-medium break-words">
                <span>{client.client_name || "An app"}</span>
                {client.registration === "dynamic" && (
                  <span class="ml-2 rounded-full border border-line px-2 py-0.5 align-middle text-xs font-normal text-muted">
                    Unverified
                  </span>
                )}
              </p>
              <p class="mt-1 text-xs text-muted break-words">
                {client.registration === "dynamic"
                  ? "The client chose this name itself; it has not been verified."
                  : `Identified by ${client.client_id}`}
              </p>
              <p class="mt-5 text-sm text-muted">Approving sends you and an access code to</p>
              <p class="mt-1 text-lg font-semibold break-all">{client.redirect_host}</p>
              <p class="mt-1 text-sm text-muted">
                {client.redirect_local
                  ? "An app on this computer, such as Claude Code. Any program here can use this address, so allow only if you just started this connection."
                  : `Allow only if you started this connection and recognize ${client.redirect_host}.`}
              </p>
              <p class="mt-6">
                {session.user.value?.name}, review the access this client is requesting.
              </p>
              <ul class="my-4 divide-y divide-line">
                <For each={model.permissions}>
                  {(permission) => <li class="py-3">{permission.label}</li>}
                </For>
              </ul>
              <p class="text-sm text-muted">
                This agent can use all of your mail and calendar. Draft permission does not allow
                sending email. You can disconnect this client at any time in Agents.
              </p>
            </>
          )}
        </Show>
        <Show when={model.error}>
          {(message) => (
            <div class="mt-4">
              <Alert>{message}</Alert>
            </div>
          )}
        </Show>
        <Show
          when={model.client}
          fallback={
            <Show when={() => model.status.value === "error"}>
              <a href="/app" class="mt-5 block text-sm text-accent underline">
                Open your inbox
              </a>
            </Show>
          }
        >
          <div class="mt-8 flex flex-wrap justify-end gap-3">
            <Button
              variant="secondary"
              disabled={!model.canDecide.value}
              busy={pressed.busy("deny", model.busy.value)}
              onClick={() => void pressed.press("deny", () => decide(false))}
            >
              Deny
            </Button>
            <Button
              disabled={!model.canDecide.value}
              busy={pressed.busy("allow", model.busy.value)}
              onClick={() => void pressed.press("allow", () => decide(true))}
            >
              Allow access
            </Button>
          </div>
        </Show>
      </Card>
    </div>
  );
}
