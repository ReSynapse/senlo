import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { useEffect } from "preact/hooks";
import { NotionConnectionModel } from "../../core/models/notion-connection.ts";
import { NotionDestinationModel } from "../../core/models/notion-destination.ts";
import { NotionDestination } from "../components/NotionDestination.tsx";
import {
  notionAuthorizationLabel,
  parseNotionReturn,
  type NotionReturn,
} from "../../core/notion-connection.ts";
import { notionAuthorizationStore } from "../lib/notion-authorization-store.ts";
import { useServices } from "../services.ts";
import { Alert, Notice } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { Loading } from "../components/Loading.tsx";
import { usePressed } from "../lib/pressed.ts";

export function Notion() {
  const { api, session, organizations, integrations } = useServices();
  const context = useComputed(() => {
    const user = session.user.value,
      org = organizations.activeId.value,
      signedIn = session.status.value === "signed-in",
      pending = session.pending.value,
      ready = organizations.status.value === "ready",
      switching = organizations.switching.value,
      role = organizations.myRole.value,
      revision = session.revision.value;
    return user && org && signedIn && !pending && ready && !switching
      ? {
          storageKey: `${user.id}:${org}`,
          authorityKey: `${user.id}:${org}:${role}:${revision}:${user.emailVerified}`,
        }
      : null;
  });
  const model = useModel(
    () =>
      new NotionConnectionModel(
        api,
        context,
        notionAuthorizationStore,
        () => crypto.randomUUID(),
        "web",
      ),
  );
  useSignalEffect(() => {
    if (model.settings.value) void integrations.refresh();
  });
  const confirmDisconnect = useSignal(false);
  const pressed = usePressed();
  useSignalEffect(() => {
    void context.value?.authorityKey;
    confirmDisconnect.value = false;
  });
  const incoming = useSignal<NotionReturn | null>(null),
    returnContext = useSignal<string | null>(null),
    returnError = useSignal<string | null>(null);
  const destination = useModel(
    () =>
      new NotionDestinationModel(
        api,
        context,
        model.settings,
        () => model.refresh(),
        () => crypto.randomUUID(),
        model.busy,
      ),
  );
  useEffect(() => {
    if (!window.location.hash) return;
    const value = parseNotionReturn(window.location.href, `${window.location.origin}/app/notion`);
    window.history.replaceState(
      window.history.state,
      "",
      window.location.pathname + window.location.search,
    );
    if (value) incoming.value = value;
    else returnError.value = "This Notion return link is invalid. Start the connection again.";
    return () => {
      incoming.value = null;
      returnContext.value = null;
    };
  }, [incoming, returnContext, returnError]);
  useSignalEffect(() => {
    const key = context.value?.authorityKey ?? null,
      callback = incoming.value;
    if (callback && key && !returnContext.peek()) returnContext.value = key;
    else if (returnContext.peek() && returnContext.peek() !== key) {
      incoming.value = null;
      returnContext.value = null;
    }
  });
  useSignalEffect(() => {
    const callback = incoming.value,
      ready = model.status.value === "ready",
      canManage = model.canManage.value,
      busy = model.busy.value;
    if (callback && ready && canManage && !busy) {
      incoming.value = null;
      void model.complete(callback);
    }
  });
  async function connect() {
    const key = context.peek()?.authorityKey,
      url = await model.connect();
    if (url && key === context.peek()?.authorityKey) window.location.assign(url);
  }
  return (
    <div class="flex min-w-0 flex-col gap-6">
      <PageHeader
        title="Notion"
        description="Connect your workspace and review the information you share when creating tasks."
      />
      <Show when={() => model.settings.value?.mode === "captured"}>
        <p role="status" class="rounded-control border border-line p-3 text-sm">
          Local captured preview. No real Notion account is contacted.
        </p>
      </Show>
      <Show when={returnError}>{(message) => <Alert>{message}</Alert>}</Show>
      <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
      <Show when={model.notice}>{(message) => <Notice>{message}</Notice>}</Show>
      <Button
        variant="secondary"
        disabled={!context.value || model.busy.value || destination.busy.value}
        busy={pressed.busy("refresh", model.busy.value)}
        onClick={() => void pressed.press("refresh", () => model.refresh())}
      >
        Refresh Notion status
      </Button>
      <Show when={() => model.status.value === "loading"}>
        <Loading label="Loading Notion settings…" />
      </Show>
      <Show
        when={() =>
          model.status.value === "ready" ||
          (model.status.value === "error" && Boolean(model.settings.value))
        }
      >
        <Show when={() => model.status.value === "error"}>
          <p role="status" class="text-sm text-muted">
            Showing the last loaded status. Refresh before making changes.
          </p>
        </Show>
        <Show when={() => !model.settings.value?.available}>
          <p role="status" class="text-sm text-muted">
            Notion connection has not been configured for this installation.
          </p>
        </Show>
        <Show when={() => !model.settings.value?.canManage}>
          <p class="text-sm text-muted">
            Workspace owners and admins with a verified email manage this connection.
          </p>
        </Show>
        <Card>
          <section aria-label="Notion workspace" class="flex flex-col items-start gap-3">
            <h2 class="font-semibold">Notion workspace</h2>
            <p>
              {model.settings.value?.connection?.workspaceName ?? "No Notion workspace connected"}
            </p>
            <p class="text-sm text-muted">
              {model.settings.value?.connection?.state === "active"
                ? "Connected"
                : model.settings.value?.connection?.state === "connecting"
                  ? "Authorization pending"
                  : model.settings.value?.connection?.state === "reconnect_required"
                    ? "Reconnect required"
                    : "Disconnected"}
            </p>
            <div class="flex flex-wrap gap-2">
              <Button
                disabled={!model.canConnect.value || destination.busy.value}
                busy={pressed.busy("connect", model.busy.value)}
                onClick={() => void pressed.press("connect", () => connect())}
              >
                {model.settings.value?.connection?.workspaceId
                  ? "Reconnect Notion"
                  : "Connect Notion"}
              </Button>
              <Show
                when={() =>
                  Boolean(model.settings.value?.connection) &&
                  model.settings.value?.connection?.state !== "revoked"
                }
              >
                <Button
                  variant="danger"
                  disabled={!model.canManage.value || destination.busy.value}
                  busy={pressed.busy("disconnect", model.busy.value)}
                  onClick={() => (confirmDisconnect.value = true)}
                >
                  Disconnect Notion
                </Button>
              </Show>
            </div>
            <Show when={confirmDisconnect}>
              <section aria-label="Confirm Notion disconnect" class="flex flex-col gap-3">
                <p>
                  Disconnect Notion from this workspace? Task creation stops until you connect
                  again. Existing tasks stay in Notion.
                </p>
                <div class="flex flex-wrap gap-2">
                  <Button
                    variant="danger"
                    disabled={!model.canManage.value || destination.busy.value}
                    onClick={() => {
                      confirmDisconnect.value = false;
                      void pressed.press("disconnect", () => model.disconnect());
                    }}
                  >
                    Confirm disconnect
                  </Button>
                  <Button variant="secondary" onClick={() => (confirmDisconnect.value = false)}>
                    Keep connection
                  </Button>
                </div>
              </section>
            </Show>
            <p class="text-sm text-muted">
              Reconnecting pauses task creation until the destination is reviewed. Disconnecting
              keeps existing tasks in Notion.
            </p>
          </section>
        </Card>
        <Show when={model.authorization}>
          {(authorization) => (
            <Card>
              <section aria-label="Notion authorization status" class="flex flex-col gap-2">
                <h2 class="font-semibold">Authorization status</h2>
                <p role="status">{notionAuthorizationLabel(authorization.state)}</p>
                <Show when={() => authorization.state === "unknown"}>
                  <p class="text-sm text-muted">
                    We couldn't confirm this. Refresh the status before connecting again.
                  </p>
                </Show>
              </section>
            </Card>
          )}
        </Show>
        <Card>
          <section aria-label="Notion task destination" class="flex flex-col gap-2">
            <h2 class="font-semibold">Task destination</h2>
            <p class="text-sm text-muted">
              {model.settings.value?.mapping?.dataSourceName ?? "No task destination selected"}
            </p>
            <p class="text-sm text-muted">
              Existing mail is never copied to Notion automatically. Task creation shares only the
              fields you review.
            </p>
            <NotionDestination model={destination} />
          </section>
        </Card>
      </Show>
    </div>
  );
}
