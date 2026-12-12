import type { ComponentType } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { For, Show } from "@preact/signals/utils";
import { useLocation } from "preact-iso";
import {
  FileText,
  Workflow,
  Globe,
  Keyboard,
  PenLine,
  Plug,
  Settings,
  ShieldCheck,
  SunMoon,
  Tags,
  Users,
} from "lucide-preact";
import { useServices } from "../services.ts";
import { DraftBubble } from "./BrandMark.tsx";
import { IntegrationIcon } from "./IntegrationIcon.tsx";
import { showRoute } from "../lib/surfaces.ts";
import { setSingleKeyShortcuts, singleKeyShortcuts } from "../lib/keyboard-preferences.ts";
import { NotificationsSwitch } from "./NotificationsSwitch.tsx";
import { setThemeChoice, THEME_CHOICES, themeChoice } from "../lib/theme.ts";

export type MailSettingsView = "domains" | "categories" | "agents";

const PAGES = [
  "/app/team",
  "/app/mail-transfer",
  "/app/automations",
  "/app/automations/forwarding",
  "/app/mail-settings",
  "/app/integrations",
  "/account-security",
];

/**
 * The cog keeps setup and administration one click away without listing it in
 * the rail. It uses the native popover so Escape and outside clicks close it.
 */
export function SettingsMenu({
  view,
  onSelectView,
  onNavigate,
  disabled = false,
}: {
  /** The mailbox view in use, when the menu is on the mail page. */
  view?: string;
  /** Opens Domains, Categories or Agents in place instead of following the link. */
  onSelectView?: (view: MailSettingsView) => void;
  /** Called when an entry is followed, so a phone drawer can close behind it. */
  onNavigate?: () => void;
  disabled?: boolean;
}) {
  const { organizations, integrations, notifications } = useServices();
  const { path } = useLocation();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!integrations.loading.peek()) void integrations.refresh();
  }, [integrations, path]);

  const integrationPages = integrations.navigation.value.map((entry) => entry.href);
  const here =
    PAGES.includes(path) ||
    integrationPages.includes(path) ||
    (path === "/app" && (view === "domains" || view === "categories" || view === "agents"));

  function place() {
    const anchor = button.current?.getBoundingClientRect(),
      rail = button.current?.closest(".mail-nav, .settings-sidebar")?.getBoundingClientRect(),
      panel = menu.current;
    if (!anchor || !panel) return;
    // Beside the rail on wider screens so it never covers navigation; above the cog in the phone drawer.
    if (rail && window.innerWidth > 760) {
      panel.style.left = `${rail.right + 8}px`;
      panel.style.bottom = `${Math.max(8, window.innerHeight - anchor.bottom)}px`;
    } else {
      panel.style.left = `${Math.max(8, anchor.right - panel.offsetWidth)}px`;
      panel.style.bottom = `${window.innerHeight - anchor.top + 8}px`;
    }
  }
  function close() {
    menu.current?.hidePopover();
    onNavigate?.();
  }
  function item(
    href: string,
    label: string,
    Icon: ComponentType<{ size?: number }>,
    mailView?: MailSettingsView,
  ) {
    const current = mailView ? path === "/app" && view === mailView : path === href;
    return (
      <a
        href={href}
        aria-current={current ? "page" : undefined}
        class={current ? "active" : ""}
        onClick={(event) => {
          close();
          if (
            mailView &&
            onSelectView &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey &&
            event.button === 0
          ) {
            event.preventDefault();
            // Preact ISO also handles prevented links; a view change is local.
            event.stopPropagation();
            onSelectView(mailView);
          }
        }}
      >
        <Icon size={16} />
        <span>{label}</span>
      </a>
    );
  }

  return (
    <>
      <button
        ref={button}
        type="button"
        class={`icon-button settings-cog ${here ? "is-here" : ""}`}
        aria-label="Settings"
        title="Settings"
        popovertarget="settings-menu"
        disabled={disabled}
      >
        <Settings size={17} aria-hidden="true" />
      </button>
      <div
        ref={menu}
        id="settings-menu"
        class="settings-menu"
        popover="auto"
        onToggle={(event) => {
          if (event.newState !== "open") return;
          place();
          // Read when the menu opens, so app start asks nothing and registers nothing.
          void notifications.load();
        }}
      >
        <nav aria-label="Settings">
          {item("/app?view=domains", "Domains", Globe, "domains")}
          {showRoute("/app/team") && item("/app/team", "Team", Users)}
          {item("/app?view=categories", "Categories", Tags, "categories")}
          {item("/app/mail-settings", "Mail settings", PenLine)}
          <Show when={organizations.canManage}>
            {item("/app/mail-transfer", "Import / export", FileText)}
          </Show>
          {item("/app/automations", "Automations", Workflow)}
          {item("/app?view=agents", "Agents", DraftBubble, "agents")}
          {/* The integrations group draws its own divider only when it lists something. */}
          <Show
            when={() => showRoute("/app/integrations") || integrations.navigation.value.length > 0}
          >
            <hr />
          </Show>
          {showRoute("/app/integrations") && item("/app/integrations", "Integrations", Plug)}
          <For each={integrations.navigation}>
            {(entry) => (
              <a
                href={entry.href}
                class={path === entry.href ? "active nested" : "nested"}
                aria-current={path === entry.href ? "page" : undefined}
                onClick={close}
              >
                <IntegrationIcon name={entry.icon} />
                <span>{entry.name}</span>
              </a>
            )}
          </For>
          <hr />
          {item("/account-security", "Account security", ShieldCheck)}
        </nav>
        <hr />
        {/* Device choices, not pages: the menu stays open so each choice reads back. */}
        <fieldset class="settings-theme">
          <legend>
            <SunMoon size={16} aria-hidden="true" />
            Theme
          </legend>
          <div class="theme-choice">
            {THEME_CHOICES.map(({ value, label }) => (
              <label key={value}>
                <input
                  type="radio"
                  name="theme"
                  value={value}
                  checked={themeChoice.value === value}
                  onChange={() => setThemeChoice(value)}
                />
                <span>{label}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label class="settings-switch">
          <Keyboard size={16} aria-hidden="true" />
          <span>Keyboard shortcuts</span>
          <input
            type="checkbox"
            role="switch"
            checked={singleKeyShortcuts.value}
            onChange={(event) => setSingleKeyShortcuts(event.currentTarget.checked)}
          />
        </label>
        <NotificationsSwitch model={notifications} />
      </div>
    </>
  );
}
