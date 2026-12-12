import type {
  IntegrationId,
  IntegrationPlacement,
} from "../../core/contracts/integration-layout.ts";
import { For, Show } from "@preact/signals/utils";
import { ArrowUpRight } from "lucide-preact";
import { IntegrationIcon } from "../components/IntegrationIcon.tsx";
import { useId } from "preact/hooks";
import { useServices } from "../services.ts";
import { PageHeader } from "../components/PageHeader.tsx";
import { Button } from "../components/Button.tsx";
import { Alert, Notice } from "../components/Alert.tsx";
import { usePressed } from "../lib/pressed.ts";
import { useRefreshOnReturn } from "../lib/use-refresh-on-return.ts";

export function Integrations() {
  const { integrations, session, organizations } = useServices(),
    prefix = useId(),
    pressed = usePressed(),
    layoutBusy = (name: string) => pressed.busy(name, integrations.layout.busy.value);
  // A layout error or pending save waits for its own check or retry.
  useRefreshOnReturn(
    () => integrations.refresh(),
    () =>
      !integrations.loading.peek() &&
      !integrations.layout.busy.peek() &&
      !integrations.layout.error.peek() &&
      !integrations.layout.hasPending.peek(),
  );
  async function change(id: IntegrationId, field: IntegrationPlacement, input: HTMLInputElement) {
    const userId = session.user.peek()?.id,
      organizationId = organizations.activeId.peek(),
      restore = document.activeElement === input;
    const saved = await integrations.setPlacement(id, field, input.checked);
    if (!restore) return;
    requestAnimationFrame(() => {
      if (
        !input.isConnected ||
        document.activeElement !== document.body ||
        session.user.peek()?.id !== userId ||
        organizations.activeId.peek() !== organizationId
      )
        return;
      if (saved) input.focus();
      else document.getElementById("check-integration-layout")?.focus();
    });
  }
  return (
    <div class="integration-settings">
      <PageHeader
        title="Integrations"
        description="Bring your tools into the conversation. Choose where each connected app appears."
      />
      <p class="text-sm text-muted">
        Your layout follows you across devices in this workspace. Connecting and sharing use each
        app’s review and permissions.
      </p>
      <Show when={integrations.layout.error}>{(error) => <Alert>{error}</Alert>}</Show>
      <Show when={integrations.layout.notice}>{(message) => <Notice>{message}</Notice>}</Show>
      <Show
        when={() =>
          integrations.layout.needsMigration.value && !integrations.layout.hasPending.value
        }
      >
        <p class="text-sm text-muted">
          Your previous browser layout is kept here. Save it once to use it on your other devices.
        </p>
        <Button
          variant="secondary"
          busy={layoutBusy("save")}
          disabled={!integrations.layout.canEdit.value}
          onClick={() => void pressed.press("save", () => integrations.layout.saveBrowserLayout())}
        >
          Save browser layout
        </Button>
      </Show>
      <Show when={() => !!integrations.layout.error.value || integrations.layout.hasPending.value}>
        <div class="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            id="check-integration-layout"
            busy={layoutBusy("check")}
            disabled={integrations.layout.busy.value}
            onClick={() => void pressed.press("check", () => integrations.layout.check())}
          >
            Check saved layout
          </Button>
          <Show when={() => integrations.layout.canRetry.value || layoutBusy("retry")}>
            <Button
              variant="secondary"
              busy={layoutBusy("retry")}
              onClick={() => void pressed.press("retry", () => integrations.layout.retry())}
            >
              Retry layout save
            </Button>
          </Show>
        </div>
      </Show>
      <Show
        when={() =>
          !integrations.loading.value && integrations.entries.value.some((entry) => entry.error)
        }
      >
        <div>
          <Button variant="secondary" onClick={() => void integrations.refresh()}>
            Try again
          </Button>
        </div>
      </Show>
      <div class="integration-list">
        <For each={integrations.entries}>
          {(entry) => (
            <section class="integration-row" aria-label={entry.name}>
              <div class="integration-heading">
                <IntegrationIcon name={entry.icon} size={22} />
                <div>
                  <h2>{entry.name}</h2>
                  <p class="text-sm text-muted">{entry.description}</p>
                </div>
              </div>
              <p class="integration-state" role="status">
                {entry.label}
                {entry.captured ? " · Local captured preview" : ""}
              </p>
              <Show when={() => entry.error}>{(error) => <Alert>{error}</Alert>}</Show>
              <Show when={() => entry.setupHint}>
                {(hint) => (
                  <p id={`${prefix}-${entry.id}-setup`} class="text-sm text-muted">
                    {hint}
                  </p>
                )}
              </Show>
              <fieldset
                aria-describedby={entry.setupHint ? `${prefix}-${entry.id}-setup` : undefined}
                disabled={
                  !entry.connected ||
                  integrations.loading.value ||
                  !integrations.layout.canEdit.value
                }
              >
                <legend class="text-sm font-medium">Use in ReSynapse Mail</legend>
                <p class="text-sm text-muted">{entry.view.description}</p>
                <For each={() => entry.placements}>
                  {(placement) => (
                    <label>
                      <input
                        type="checkbox"
                        checked={placement.checked}
                        disabled={!placement.available}
                        onChange={(event) =>
                          void change(entry.id, placement.field, event.currentTarget)
                        }
                      />
                      {placement.label}
                    </label>
                  )}
                </For>
              </fieldset>
              <a class="integration-manage" href={entry.href}>
                {entry.connected ? `Manage ${entry.name}` : `Set up ${entry.name}`}
                <ArrowUpRight size={16} aria-hidden="true" />
              </a>
              <Show<{ label: string; href: string } | null> when={() => entry.history}>
                {(history) => (
                  <a class="integration-manage ml-4" href={history.href}>
                    {history.label}
                    <ArrowUpRight size={16} aria-hidden="true" />
                  </a>
                )}
              </Show>
            </section>
          )}
        </For>
      </div>
      <section class="integration-agents" aria-label="Agent connections">
        <h2>Agents work alongside you</h2>
        <p class="text-sm text-muted">
          Connect an agent to read context and prepare work within the permissions you choose. You
          review and send email.
        </p>
        <a href="/app?view=agents">
          Manage agent permissions
          <ArrowUpRight size={16} aria-hidden="true" />
        </a>
      </section>
    </div>
  );
}
