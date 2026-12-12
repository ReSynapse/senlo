import { useComputed, useModel, useSignal } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { ArrowUpRight, CalendarDays, Mail as MailIcon, PenLine } from "lucide-preact";
import { DraftBubble } from "../../components/BrandMark.tsx";
import { AGENT_SCOPE_LABELS } from "../../../core/contracts/agents.ts";
import { SENDING_STOPPED_MESSAGE } from "../../../core/contracts/mail.ts";
import { AgentsModel } from "../../../core/models/agents.ts";
import { AgentDraftsModel } from "../../../core/models/agent-drafts.ts";
import { eventCreationContext } from "../../../core/models/event-creation-context.ts";
import { appPath } from "../../../core/agent-results.ts";
import type { MailModel } from "../../../core/models/mail.ts";
import { Alert, Notice } from "../../components/Alert.tsx";
import { ConfirmationDialog } from "../../components/ConfirmationDialog.tsx";
import { useServices } from "../../services.ts";
import { Loading } from "../../components/Loading.tsx";
import { PageHeader } from "../../components/PageHeader.tsx";
import { useRefreshOnReturn } from "../../lib/use-refresh-on-return.ts";

type AgentGrant = InstanceType<typeof AgentsModel>["grants"]["value"][number];

export function Agents({ model }: { model: MailModel }) {
  const { api, session, organizations } = useServices();
  const account = useComputed(() => (session.pending.value ? null : session.user.value?.id));
  const connections = useModel(() => new AgentsModel(api, account));
  const scope = eventCreationContext(session, organizations);
  const authority = useComputed(() => scope.value?.authorityKey ?? null);
  const drafts = useModel(() => new AgentDraftsModel(api, authority));
  const copied = useSignal<"idle" | "copied" | "failed">("idle");
  const disconnecting = useSignal<AgentGrant | null>(null),
    disconnected = useSignal(""),
    retrying = useSignal(false);
  const endpoint = `${window.location.origin}/api/mcp`;
  useRefreshOnReturn(
    () => drafts.load(),
    () =>
      Boolean(authority.peek()) && drafts.status.peek() !== "loading" && !drafts.loadingMore.peek(),
  );
  useRefreshOnReturn(
    () => connections.load(),
    () =>
      !connections.busy.peek() &&
      connections.status.peek() !== "loading" &&
      !session.pending.peek() &&
      !disconnecting.peek(),
  );
  return (
    <section class="settings-page">
      <PageHeader
        title="Agents"
        description="Connect your mail to ChatGPT, Codex, or any MCP client. You choose what it can access."
      />
      <section class="agent-draft-review" aria-labelledby="agent-draft-heading">
        <div class="agent-draft-heading">
          <h2 id="agent-draft-heading">Drafts to review</h2>
        </div>
        <Show when={() => drafts.drafts.value.length > 0}>
          <p>Prepared by your agents. Review the current draft before sending.</p>
        </Show>
        <Show when={model.sendingStopped}>
          <Alert>{SENDING_STOPPED_MESSAGE}</Alert>
        </Show>
        <Show when={drafts.error}>{(error) => <Alert>{error}</Alert>}</Show>
        <Show when={() => drafts.status.value === "error"}>
          <div>
            <button
              class="secondary-button"
              disabled={!authority.value}
              onClick={() => void drafts.load()}
            >
              Try again
            </button>
          </div>
        </Show>
        <Show when={() => drafts.status.value === "loading"}>
          <Loading label="Loading drafts…" />
        </Show>
        <Show when={() => drafts.status.value === "ready" && drafts.drafts.value.length === 0}>
          <p role="status">No agent drafts waiting.</p>
        </Show>
        <ul class="agent-draft-list">
          <For each={drafts.drafts}>
            {(draft) => (
              <li>
                <a
                  href={appPath(organizations.activeId.value ?? "", "mail", draft.id)}
                  aria-label={`Review draft ${draft.subject || "(No subject)"}`}
                  onClick={(event) => {
                    if (
                      event.button !== 0 ||
                      event.metaKey ||
                      event.ctrlKey ||
                      event.shiftKey ||
                      event.altKey
                    )
                      return;
                    event.preventDefault();
                    event.stopPropagation();
                    void model.openById(draft.id);
                  }}
                >
                  <span>{draft.subject || "(No subject)"}</span>
                  <ArrowUpRight size={16} aria-hidden="true" />
                </a>
                <p>
                  {draft.kind === "edit" ? "Updated" : "Created"}
                  {draft.via === "browser" ? " via browser tools" : " via a connected agent"}
                  {" · "}
                  <time dateTime={new Date(draft.preparedAt).toISOString()}>
                    {new Intl.DateTimeFormat(undefined, {
                      dateStyle: "medium",
                      timeStyle: "short",
                    }).format(draft.preparedAt)}
                  </time>
                </p>
                <Show when={() => draft.changed}>
                  <p>Changed since preparation</p>
                </Show>
                <Show when={() => draft.sendNeedsReview}>
                  <p class="agent-draft-send-status">Check send status before making changes.</p>
                </Show>
              </li>
            )}
          </For>
        </ul>
        <Show when={drafts.nextCursor}>
          <button
            class="secondary-button"
            aria-busy={drafts.loadingMore.value || undefined}
            disabled={drafts.loadingMore.value}
            onClick={() => void drafts.more()}
          >
            Load more drafts
          </button>
        </Show>
      </section>
      <div class="connection-line">
        <div class="connection-icon">
          <DraftBubble size={24} />
        </div>
        <div>
          <h2>Connect with MCP</h2>
          <p>
            Use this server URL in your client’s connector settings, then sign in and approve
            permissions.
          </p>
        </div>
      </div>
      <label class="endpoint-label">
        Server URL
        <div class="endpoint-field">
          <input value={endpoint} readOnly />
          <button
            class="secondary-button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(endpoint);
                copied.value = "copied";
                setTimeout(() => {
                  if (copied.peek() === "copied") copied.value = "idle";
                }, 2000);
              } catch {
                copied.value = "failed";
              }
            }}
          >
            {copied.value === "copied" ? "Copied" : "Copy URL"}
          </button>
        </div>
      </label>
      <Show when={() => copied.value === "failed"}>
        <p role="alert" class="form-error">
          Copy is unavailable here. Select the URL and copy it.
        </p>
      </Show>
      <div class="permissions-list">
        <h2>What agents can do</h2>
        <p>
          <MailIcon size={18} />
          <span>
            <strong>Read mail</strong>
            <small>Find messages, read conversations and categories.</small>
          </span>
        </p>
        <p>
          <PenLine size={18} />
          <span>
            <strong>Write drafts</strong>
            <small>Your agent prepares a reply. You review and send it.</small>
          </span>
        </p>
        <p>
          <CalendarDays size={18} />
          <span>
            <strong>Use your calendar</strong>
            <small>
              Read events and add one linked to a conversation. Editing and removal need separate
              permission.
            </small>
          </span>
        </p>
      </div>
      <h2>Your connections</h2>
      <Show when={disconnected}>{(notice) => <Notice>{notice}</Notice>}</Show>
      <Show when={() => (disconnecting.value ? null : connections.error.value)}>
        {(error) => <Alert>{error}</Alert>}
      </Show>
      <Show
        when={() => connections.grants.value.length > 0}
        fallback={
          connections.status.value === "ready" ? (
            <p role="status">No connected agents yet.</p>
          ) : connections.status.value === "error" ? (
            <p role="status">Couldn't load your connections.</p>
          ) : (
            <Loading label="Loading connections…" />
          )
        }
      >
        <For each={connections.grants}>
          {(grant) => (
            <div class="category-setting">
              <div>
                <strong>{grant.clientName}</strong>
                <p>{grant.scopes.map((scope) => AGENT_SCOPE_LABELS[scope] ?? scope).join(" · ")}</p>
              </div>
              <button
                class="quiet-button danger-text"
                disabled={connections.busy.value}
                aria-label={`Disconnect ${grant.clientName}`}
                onClick={() => {
                  connections.error.value = null;
                  disconnected.value = "";
                  disconnecting.value = grant;
                }}
              >
                Disconnect
              </button>
            </div>
          )}
        </For>
      </Show>
      <Show when={() => connections.status.value === "error" || retrying.value}>
        <div>
          <button
            class="secondary-button"
            aria-busy={retrying.value || undefined}
            disabled={connections.busy.value || session.pending.value || retrying.value}
            onClick={async () => {
              retrying.value = true;
              try {
                await connections.load();
              } finally {
                retrying.value = false;
              }
            }}
          >
            Try again
          </button>
        </div>
      </Show>
      <Show when={disconnecting}>
        {(grant) => (
          <ConfirmationDialog
            title={`Disconnect ${grant.clientName}?`}
            confirmLabel="Disconnect"
            confirm={async () => {
              if (await connections.revoke(grant.id)) {
                disconnecting.value = null;
                disconnected.value = `${grant.clientName} disconnected.`;
              }
            }}
            cancel={() => (disconnecting.value = null)}
            busy={connections.busy.value}
            error={connections.error.value}
          >
            <p>
              Its access stops immediately, including any refresh. Connect it again to restore
              access.
            </p>
          </ConfirmationDialog>
        )}
      </Show>
      <h2>In the browser</h2>
      <p>Browsers with built-in agent tools can use your mail too, signed in as you.</p>
      <Show when={() => model.deliveryMode.value === "local"}>
        <p class="form-help">This local copy isn't reachable from ChatGPT; use the hosted app.</p>
      </Show>
    </section>
  );
}
