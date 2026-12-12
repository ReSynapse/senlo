import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import * as WebBrowser from "expo-web-browser";
import { uuid } from "expo-modules-core";
import { NotionConnectionModel } from "../../../../src/core/models/notion-connection.ts";
import { NotionDestinationModel } from "../../../../src/core/models/notion-destination.ts";
import { NotionDestination } from "./NotionDestination";
import { notionAuthorizationLabel } from "../../../../src/core/notion-connection.ts";
import { api, organizations, session } from "../services";
import { Button, ErrorMessage, Sheet } from "../components";
import { useTheme } from "../styles";
import {
  nativeNotionFlowScope,
  nativeNotionReturn,
  NOTION_CALLBACK_URL,
  notionAuthorizationStore,
  receiveNotionReturn,
} from "../notion-authorization";

export function NotionSheet({ close }: { close: () => void }) {
  useSignals();
  const { ui } = useTheme();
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
    () => new NotionConnectionModel(api, context, notionAuthorizationStore, uuid.v4, "native"),
  );
  const linkError = useSignal<string | null>(null);
  const destination = useModel(
    () =>
      new NotionDestinationModel(
        api,
        context,
        model.settings,
        () => model.refresh(),
        uuid.v4,
        model.busy,
      ),
  );
  useSignalEffect(() => {
    const returned = nativeNotionReturn.value,
      key = context.value?.storageKey ?? null,
      ready = model.status.value === "ready",
      canManage = model.canManage.value,
      busy = model.busy.value;
    if (!returned || !key || !ready || busy) return;
    if (returned.owner && returned.owner !== key) {
      nativeNotionReturn.value = null;
      nativeNotionFlowScope.value = null;
      return;
    }
    if (!canManage) return;
    nativeNotionReturn.value = null;
    nativeNotionFlowScope.value = key;
    void model.complete(returned.payload).finally(() => {
      if (nativeNotionFlowScope.peek() === key) nativeNotionFlowScope.value = null;
    });
  });
  async function connect() {
    const owner = context.peek(),
      url = await model.connect();
    if (!url || !owner || owner.authorityKey !== context.peek()?.authorityKey) return;
    linkError.value = null;
    nativeNotionFlowScope.value = owner.storageKey;
    try {
      const result = await WebBrowser.openAuthSessionAsync(url, NOTION_CALLBACK_URL);
      if (result.type === "success") {
        if (!receiveNotionReturn(result.url, owner.storageKey)) {
          nativeNotionFlowScope.value = null;
          if (owner.storageKey === context.peek()?.storageKey)
            linkError.value = "The Notion return link was invalid. Start the connection again.";
        }
      } else if (nativeNotionFlowScope.peek() === owner.storageKey)
        nativeNotionFlowScope.value = null;
    } catch {
      if (nativeNotionFlowScope.peek() === owner.storageKey) nativeNotionFlowScope.value = null;
      if (owner.storageKey === context.peek()?.storageKey)
        linkError.value =
          "Could not open Notion authorization. Refresh status before trying again.";
    }
  }
  function dismiss() {
    nativeNotionReturn.value = null;
    nativeNotionFlowScope.value = null;
    close();
  }
  return (
    <Sheet
      fullHeight
      title="Notion"
      close={dismiss}
      closeDisabled={model.busy.value || destination.busy.value}
    >
      <ErrorMessage message={linkError.value || model.error.value} />
      {model.notice.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.body}>
          {model.notice.value}
        </Text>
      ) : null}
      <Button
        label="Refresh Notion status"
        kind="quiet"
        disabled={!context.value || model.busy.value || destination.busy.value}
        onPress={() => void model.refresh()}
      />
      {model.status.value === "loading" ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          Loading Notion settings…
        </Text>
      ) : null}
      {model.status.value === "ready" ? (
        <>
          {!model.settings.value?.available ? (
            <Text style={ui.muted}>
              Notion connection has not been configured for this installation.
            </Text>
          ) : null}
          {!model.settings.value?.canManage ? (
            <Text style={ui.muted}>
              Workspace owners and admins with a verified email manage this connection.
            </Text>
          ) : null}
          {model.settings.value?.mode === "captured" ? (
            <Text accessibilityLiveRegion="polite" style={ui.muted}>
              Local captured preview. No real Notion account is contacted.
            </Text>
          ) : null}
          <View style={ui.card}>
            <Text accessibilityRole="header" style={ui.heading}>
              Notion workspace
            </Text>
            <Text style={ui.body}>
              {model.settings.value?.connection?.workspaceName ?? "No Notion workspace connected"}
            </Text>
            <Text style={ui.muted}>
              {model.settings.value?.connection?.state === "active"
                ? "Connected"
                : model.settings.value?.connection?.state === "connecting"
                  ? "Authorization pending"
                  : model.settings.value?.connection?.state === "reconnect_required"
                    ? "Reconnect required"
                    : "Disconnected"}
            </Text>
            <Button
              label={
                model.settings.value?.connection?.workspaceId
                  ? "Reconnect Notion"
                  : "Connect Notion"
              }
              disabled={!model.canConnect.value || destination.busy.value}
              onPress={() => void connect()}
            />
            {model.settings.value?.connection &&
            model.settings.value.connection.state !== "revoked" ? (
              <Button
                label="Disconnect Notion"
                kind="danger"
                disabled={!model.canManage.value || destination.busy.value}
                onPress={() => void model.disconnect()}
              />
            ) : null}
            <Text style={ui.muted}>
              Reconnecting pauses task creation until the destination is reviewed. Disconnecting
              keeps existing tasks in Notion.
            </Text>
          </View>
          {model.authorization.value ? (
            <View style={ui.card}>
              <Text accessibilityRole="header" style={ui.heading}>
                Authorization status
              </Text>
              <Text accessibilityLiveRegion="polite" style={ui.body}>
                {notionAuthorizationLabel(model.authorization.value.state)}
              </Text>
            </View>
          ) : null}
          <View style={ui.card}>
            <Text accessibilityRole="header" style={ui.heading}>
              Task destination
            </Text>
            <Text style={ui.muted}>
              {model.settings.value?.mapping?.dataSourceName ?? "No task destination selected"}
            </Text>
            <Text style={ui.muted}>Existing mail is never copied to Notion automatically.</Text>
            <NotionDestination model={destination} />
          </View>
        </>
      ) : null}
    </Sheet>
  );
}
