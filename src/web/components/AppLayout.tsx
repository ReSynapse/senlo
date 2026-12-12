import { useComputed, useSignal, useSignalEffect } from "@preact/signals";
import {
  CalendarDays,
  ChevronDown,
  HardDrive,
  Inbox,
  MessageCircle,
  ListTodo,
  Menu,
  X,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-preact";
import { Show } from "@preact/signals/utils";
import type { ComponentChildren, TargetedEvent } from "preact";
import { useLocation } from "preact-iso";
import { withNext } from "../lib/navigation.ts";
import { sidebarCollapsed, toggleSidebar } from "../lib/sidebar-preferences.ts";
import { showRoute, surfaces } from "../lib/surfaces.ts";
import { useServices } from "../services.ts";
import { Alert } from "./Alert.tsx";
import { Button, BUTTON_CLASSES } from "./Button.tsx";
import { BrandName, ReSynapseMark } from "./BrandMark.tsx";
import { SettingsMenu } from "./SettingsMenu.tsx";
import { VerifyEmailBanner } from "./VerifyEmailBanner.tsx";
import { initials } from "../pages/mail/format.ts";
import { BootScreen, Loading } from "./Loading.tsx";

const PRODUCT = import.meta.env.VITE_PRODUCT_NAME;

const NAV = [
  { href: "/app", label: "Inbox", icon: Inbox },
  { href: "/app?view=calendar", label: "Calendar", icon: CalendarDays },
  { href: "/app/tasks", label: "Tasks", icon: ListTodo },
  { href: "/app/drive", label: "Drive", icon: HardDrive },
  { href: "/app/chat", label: "Chat", icon: MessageCircle },
] as const;

/**
 * Shell for every /app page: waits for the session, sends signed-out visitors
 * to sign in (and back afterwards), loads organizations, and renders the
 * header. Pages inside only render when there is an active organization.
 */
export function AppLayout({ children }: { children: ComponentChildren }) {
  const { session, organizations, integrations } = useServices();
  const navigationOpen = useSignal(false);
  const switchable = useComputed(() =>
    organizations.organizations.value.length > 1 ? organizations.active.value : null,
  );
  const { route, path, url } = useLocation();

  useSignalEffect(() => {
    const status = session.status.value,
      workspaceStatus = organizations.status.value,
      workspaceBusy = organizations.busy.value;
    if (status === "signed-out") {
      // An expired provider callback cannot complete in a new login session.
      // Drop its fragment before creating a sign-in URL so OAuth material never
      // moves from a fragment into the continuation query/referrer.
      const privateCallback = path === "/app/notion";
      if (privateCallback) window.history.replaceState(window.history.state, "", path);
      route(withNext("/sign-in", privateCallback ? path : url), true);
    }
    if (status === "signed-in" && workspaceStatus === "idle" && !workspaceBusy)
      void organizations.load();
  });

  async function signOut() {
    if (await session.signOut()) {
      organizations.status.value = "idle";
      route(surfaces.publicSite ? "/" : "/sign-in");
    }
  }

  async function onSwitch(event: TargetedEvent<HTMLSelectElement>) {
    const select = event.currentTarget;
    const value = select.value;
    const current = organizations.activeId.peek() ?? "";
    // The DOM keeps whatever was picked until `value` changes; restore it after a failed switch.
    if (!(await organizations.switchTo(value))) select.value = current;
  }

  const status = session.status.value;
  if (status === "unknown" || status === "signed-out") {
    return <BootScreen label="Opening your mail…" />;
  }
  if (status === "unavailable") {
    return (
      <div class="mx-auto flex max-w-md flex-col items-start gap-3 p-8">
        <Alert>{session.error.value ?? "Could not reach the server."}</Alert>
        <Button variant="secondary" onClick={() => void session.refresh()}>
          Try again
        </Button>
      </div>
    );
  }

  return (
    <div class={`settings-shell ${sidebarCollapsed.value ? "nav-collapsed" : ""}`}>
      <aside
        class="settings-sidebar"
        aria-label="Workspace navigation"
        onKeyDown={(event) => {
          // Escape on an open menu (settings, More actions) only closes the menu.
          if (document.querySelector("[popover]:popover-open")) return;
          if (event.key === "Escape" && navigationOpen.value) {
            navigationOpen.value = false;
            event.currentTarget.querySelector<HTMLButtonElement>(".settings-menu-toggle")?.focus();
          }
        }}
      >
        <div class="settings-brand-row">
          <a href="/app" class="brand" aria-label={`${PRODUCT} inbox`}>
            <ReSynapseMark size={30} />
            <span class="nav-label">
              <BrandName name={PRODUCT} />
            </span>
          </a>
          <button
            class="icon-button nav-collapse has-tip"
            aria-label={sidebarCollapsed.value ? "Expand sidebar" : "Collapse sidebar"}
            data-tip={sidebarCollapsed.value ? "Expand" : "Collapse"}
            aria-expanded={!sidebarCollapsed.value}
            aria-controls="settings-navigation"
            onClick={toggleSidebar}
          >
            {sidebarCollapsed.value ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
          </button>
          <button
            class="icon-button settings-menu-toggle has-tip"
            aria-label="Toggle workspace navigation"
            data-tip="Menu"
            aria-expanded={navigationOpen.value}
            aria-controls="settings-navigation"
            onClick={() => (navigationOpen.value = !navigationOpen.value)}
          >
            {navigationOpen.value ? <X size={18} /> : <Menu size={18} />}
          </button>
        </div>
        <div
          id="settings-navigation"
          class={`settings-navigation ${navigationOpen.value ? "is-open" : ""}`}
        >
          {/* One workspace per person for now; switching appears only for older multi-workspace accounts. */}
          <Show when={switchable}>
            {(active) => (
              <div class="workspace-picker">
                <select
                  aria-label="Organization"
                  value={active.id}
                  onChange={onSwitch}
                  disabled={organizations.busy.value || session.pending.value}
                >
                  {organizations.organizations.value.map((org) => (
                    <option key={org.id} value={org.id}>
                      {org.name}
                    </option>
                  ))}
                </select>
                <ChevronDown size={14} aria-hidden="true" />
              </div>
            )}
          </Show>
          <nav aria-label="App" class="folder-nav">
            {NAV.filter(
              (item) =>
                showRoute(item.href) &&
                (item.label !== "Tasks" ||
                  path === item.href ||
                  integrations.workTabs.value.some((tab) => tab.id === "tasks")),
            ).map((item) => {
              const Icon = item.icon,
                current = path === item.href;
              return (
                <a
                  key={item.href}
                  href={item.href}
                  aria-current={current ? "page" : undefined}
                  class={current ? "active" : ""}
                  title={sidebarCollapsed.value ? item.label : undefined}
                  onClick={() => (navigationOpen.value = false)}
                >
                  <Icon size={17} aria-hidden="true" />
                  <span class="nav-label">{item.label}</span>
                </a>
              );
            })}
          </nav>
          <div class="settings-sidebar-foot profile-row">
            <span class="profile-avatar" aria-hidden="true">
              {initials(session.user.value?.name || "Me")}
            </span>
            <div class="nav-label">
              <strong>{session.user.value?.name}</strong>
              <small>{session.user.value?.email}</small>
            </div>
            <SettingsMenu />
            <button
              class="icon-button"
              aria-label="Sign out"
              title="Sign out"
              disabled={session.pending.value}
              onClick={signOut}
            >
              <LogOut size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      </aside>
      <div class="settings-workspace">
        <VerifyEmailBanner />
        <main class="settings-content">
          <Show
            when={() => organizations.active.value || path === "/app/new-organization"}
            fallback={
              <Show
                when={() => organizations.status.value === "error"}
                fallback={
                  <Show
                    when={() => organizations.status.value === "ready"}
                    fallback={<Loading label="Opening your mail…" />}
                  >
                    <div class="flex flex-col items-start gap-3 text-sm">
                      <p>This account has no mailbox workspace.</p>
                      {surfaces.workspaces ? (
                        <a href="/app/new-organization" class={BUTTON_CLASSES.primary}>
                          Create an organization
                        </a>
                      ) : null}
                    </div>
                  </Show>
                }
              >
                <div class="flex flex-col items-start gap-3">
                  <Alert>{organizations.error.value ?? "Could not load your organizations."}</Alert>
                  <Show when={organizations.notice}>
                    {(message) => (
                      <p role="status" class="text-sm">
                        {message}
                      </p>
                    )}
                  </Show>
                  <Button variant="secondary" onClick={() => void organizations.load()}>
                    Try again
                  </Button>
                </div>
              </Show>
            }
          >
            {children}
          </Show>
        </main>
      </div>
    </div>
  );
}
