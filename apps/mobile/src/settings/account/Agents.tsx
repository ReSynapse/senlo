import { useMemo } from "react";
import { useComputed, useModel, useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Pressable, Text, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { CalendarDays, Mail, PenLine, ShieldCheck } from "lucide-react-native";
import { AGENT_SCOPE_LABELS } from "../../../../../src/core/contracts/agents.ts";
import { SENDING_STOPPED_MESSAGE } from "../../../../../src/core/contracts/mail.ts";
import { AgentsModel } from "../../../../../src/core/models/agents.ts";
import { AgentDraftsModel } from "../../../../../src/core/models/agent-drafts.ts";
import { eventCreationContext } from "../../../../../src/core/models/event-creation-context.ts";
import type { MobileMailboxModel } from "../../../../../src/core/models/mobile-mailbox.ts";
import { api, organizations, session } from "../../services";
import { API_URL } from "../../config";
import { Button, ErrorMessage, Loading, Sheet } from "../../components";
import { ConfirmDialog, LoadingLine, Pill, type IconType } from "../../calm";
import { useTheme } from "../../styles";

type AgentGrant = InstanceType<typeof AgentsModel>["grants"]["value"][number];

const PERMISSIONS: readonly { icon: IconType; title: string; detail: string }[] = [
  {
    icon: Mail,
    title: "Read mail",
    detail: "Find messages, read conversations and categories.",
  },
  {
    icon: PenLine,
    title: "Write drafts",
    detail: "Your agent prepares a reply. You review and send it.",
  },
  {
    icon: CalendarDays,
    title: "Use your calendar",
    detail:
      "Read events and add one linked to a conversation. Editing and removal need separate permission.",
  },
];

/** Web's Agents page: drafts to review, the MCP address, permissions and connections. */
export function AgentsSheet({
  model,
  close,
  openMail,
}: {
  model: MobileMailboxModel;
  close: () => void;
  openMail: (id: string) => void;
}) {
  useSignals();
  const { ui, colors } = useTheme();
  const account = useComputed(() => (session.pending.value ? null : session.user.value?.id));
  const connections = useModel(() => new AgentsModel(api, account));
  const scope = useMemo(() => eventCreationContext(session, organizations), []);
  const authority = useComputed(() => scope.value?.authorityKey ?? null);
  const drafts = useModel(() => new AgentDraftsModel(api, authority));
  const copied = useSignal<"idle" | "copied" | "failed">("idle");
  const disconnecting = useSignal<AgentGrant | null>(null),
    disconnected = useSignal("");
  const endpoint = `${API_URL}/api/mcp`;
  const pending = disconnecting.value;
  return (
    <Sheet title="Agents" fullHeight close={close} closeDisabled={connections.busy.value}>
      <Text style={ui.muted}>
        Connect ReSynapse Mail to ChatGPT, Codex, or any MCP client. You choose what it can access.
      </Text>

      <Text accessibilityRole="header" style={ui.heading}>
        Drafts to review
      </Text>
      <Text style={ui.muted}>
        Prepared by your agents. Review the current draft before sending.
      </Text>
      {model.mail.sendingStopped.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.body}>
          {SENDING_STOPPED_MESSAGE}
        </Text>
      ) : null}
      <ErrorMessage message={drafts.error.value} />
      {drafts.status.value === "error" ? (
        <Pill label="Try again" disabled={!authority.value} onPress={() => void drafts.load()} />
      ) : null}
      {drafts.status.value === "loading" ? <Loading label="Loading drafts…" /> : null}
      {drafts.status.value === "ready" && drafts.drafts.value.length === 0 ? (
        <Text style={ui.muted}>
          No agent drafts waiting. Drafts your agent prepares show up here.
        </Text>
      ) : null}
      {drafts.drafts.value.map((draft) => (
        <Pressable
          key={draft.id}
          accessibilityRole="button"
          accessibilityLabel={`Review draft ${draft.subject || "(No subject)"}`}
          onPress={() => openMail(draft.id)}
          style={({ pressed }) => [{ gap: 2, paddingVertical: 8 }, pressed && { opacity: 0.6 }]}
        >
          <Text style={[ui.body, { color: colors.accent }]}>
            {draft.subject || "(No subject)"} ›
          </Text>
          <Text style={ui.muted}>
            {draft.kind === "edit" ? "Updated" : "Created"}
            {draft.via === "browser" ? " via browser tools" : " via a connected agent"}
            {" · "}
            {new Intl.DateTimeFormat(undefined, {
              dateStyle: "medium",
              timeStyle: "short",
            }).format(draft.preparedAt)}
          </Text>
          {draft.changed ? <Text style={ui.muted}>Changed since preparation</Text> : null}
          {draft.sendNeedsReview ? (
            <Text style={ui.muted}>Check send status before making changes.</Text>
          ) : null}
        </Pressable>
      ))}
      {drafts.nextCursor.value ? (
        <Button
          label="Load more drafts"
          kind="quiet"
          busy={drafts.loadingMore.value}
          onPress={() => void drafts.more()}
        />
      ) : null}

      <Text accessibilityRole="header" style={ui.heading}>
        Connect with MCP
      </Text>
      <Text style={ui.muted}>
        Use this server URL in your client’s connector settings, then sign in and approve
        permissions.
      </Text>
      {/* The URL rests on the sheet with its copy action, no card around it. */}
      <View style={ui.row}>
        <Text selectable accessibilityLabel="Server URL" style={[ui.body, ui.grow]}>
          {endpoint}
        </Text>
        <Pill
          label={copied.value === "copied" ? "Copied" : "Copy URL"}
          onPress={() => {
            Clipboard.setStringAsync(endpoint).then(
              () => {
                copied.value = "copied";
                setTimeout(() => {
                  if (copied.peek() === "copied") copied.value = "idle";
                }, 2000);
              },
              () => (copied.value = "failed"),
            );
          }}
        />
      </View>
      {copied.value === "failed" ? (
        <ErrorMessage message="Copy is unavailable here. Select the URL and copy it." />
      ) : null}
      <Text style={ui.muted}>
        {API_URL.startsWith("https:")
          ? "Use the hosted HTTPS URL for remote connections."
          : "Local preview: a public HTTPS deployment is required to connect ChatGPT."}
      </Text>

      <Text accessibilityRole="header" style={ui.heading}>
        What agents can do
      </Text>
      {PERMISSIONS.map(({ icon: Icon, title, detail }) => (
        <View key={title} style={[ui.row, { alignItems: "flex-start" }]}>
          <Icon size={18} color={colors.muted} strokeWidth={1.8} />
          <View style={ui.grow}>
            <Text style={[ui.body, { fontWeight: "600" }]}>{title}</Text>
            <Text style={ui.muted}>{detail}</Text>
          </View>
        </View>
      ))}
      <View style={[ui.row, { alignItems: "flex-start" }]}>
        <ShieldCheck size={20} color={colors.accent} strokeWidth={1.8} />
        <Text style={[ui.muted, ui.grow]}>Agents get only the access you approve.</Text>
      </View>

      <Text accessibilityRole="header" style={ui.heading}>
        Your connections
      </Text>
      {disconnected.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {disconnected.value}
        </Text>
      ) : null}
      {pending ? null : <ErrorMessage message={connections.error.value} />}
      {connections.grants.value.length === 0 ? (
        connections.status.value === "ready" || connections.status.value === "error" ? (
          <Text accessibilityLiveRegion="polite" style={ui.muted}>
            {connections.status.value === "ready"
              ? "No connected agents yet."
              : "Connections could not be checked."}
          </Text>
        ) : (
          <LoadingLine label="Loading agent connections" />
        )
      ) : null}
      {connections.grants.value.map((grant) => (
        <View key={grant.id} style={[ui.row, { paddingVertical: 6 }]}>
          <View style={ui.grow}>
            <Text style={[ui.body, { fontWeight: "600" }]}>{grant.clientName}</Text>
            <Text style={ui.muted}>
              {grant.scopes.map((item) => AGENT_SCOPE_LABELS[item] ?? item).join(" · ")}
            </Text>
          </View>
          <Pill
            label="Disconnect"
            accessibilityLabel={`Disconnect ${grant.clientName}`}
            disabled={connections.busy.value}
            onPress={() => {
              connections.error.value = null;
              disconnected.value = "";
              disconnecting.value = grant;
            }}
          />
        </View>
      ))}
      {connections.status.value === "error" ? (
        <Pill
          label="Try again"
          busy={connections.busy.value}
          disabled={session.pending.value}
          onPress={() => void connections.load()}
        />
      ) : null}
      {pending ? (
        <ConfirmDialog
          title={`Disconnect ${pending.clientName}?`}
          body="Its access stops immediately, including any refresh. Connect it again to restore access."
          confirmLabel="Disconnect"
          danger
          busy={connections.busy.value}
          error={connections.error.value}
          onCancel={() => (disconnecting.value = null)}
          onConfirm={() => {
            void connections.revoke(pending.id).then((ok) => {
              if (!ok) return;
              disconnecting.value = null;
              disconnected.value = `${pending.clientName} disconnected.`;
            });
          }}
        />
      ) : null}
    </Sheet>
  );
}
