import { useModel } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { useCallback, useEffect } from "preact/hooks";
import { useLocation } from "preact-iso";
import { LoginFlowModel } from "../../core/models/login-flow.ts";
import { ConnectionRecovery } from "../components/ConnectionRecovery.tsx";
import { Alert } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { openLoginNavigation } from "../lib/oauth.ts";
import { useServices } from "../services.ts";
import { Loading } from "../components/Loading.tsx";
import { usePageTitle } from "../lib/head.ts";

export function ResumeConnection() {
  usePageTitle("Continue your connection");
  const { api, session } = useServices(),
    { query, route } = useLocation();
  const model = useModel(() => new LoginFlowModel(api, session));
  const raw = query.oauth_query || "";
  const valid = new URLSearchParams(raw).has("client_id");
  const navigate = useCallback(() => openLoginNavigation(model, route), [model, route]);
  useEffect(() => {
    model.request.value = { oauthQuery: valid ? raw : null, next: "/app" };
  }, [model, raw, valid]);
  useEffect(() => {
    if (!valid) return;
    if (session.status.value === "signed-out") route("/sign-in?" + raw, true);
    else if (session.status.value === "signed-in") void model.resumeAfterSso().then(navigate);
  }, [model, raw, valid, session.status.value, route, navigate]);
  return (
    <Show
      when={model.hasConnection}
      fallback={
        <div class="mx-auto max-w-sm">
          <Card>
            <h1 class="text-xl font-semibold">Continue your connection</h1>
            <Show when={model.error}>
              {(message) => (
                <div class="mt-4">
                  <Alert>{message}</Alert>
                </div>
              )}
            </Show>
            <Show when={() => !valid}>
              <div class="mt-4">
                <Alert>This connection request is missing. Restart it from your client.</Alert>
              </div>
            </Show>
            <Show when={() => valid && session.status.value === "unknown"}>
              <Loading label="Checking your session…" class="mt-4" />
            </Show>
            <Show when={() => valid && session.status.value === "unavailable"}>
              <div class="mt-4">
                <Alert>We couldn’t check your session. Try again.</Alert>
                <div class="mt-4">
                  <Button onClick={() => void session.refresh()}>Retry session check</Button>
                </div>
              </div>
            </Show>
            <a href="/app" class="mt-5 block text-sm text-muted underline">
              Open your inbox
            </a>
          </Card>
        </div>
      }
    >
      <ConnectionRecovery model={model} onNavigate={navigate} />
    </Show>
  );
}
