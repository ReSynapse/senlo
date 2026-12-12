import { useComputed, type ReadonlySignal, type Signal } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import type { RefObject } from "preact";
import {
  CalendarClock,
  CalendarDays,
  ChevronDown,
  ChevronRight,
  FileText,
  HardDrive,
  Inbox,
  ListTodo,
  LogOut,
  MessageCircle,
  PanelLeftClose,
  PanelLeftOpen,
  PenLine,
  Plus,
  Send,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-preact";
import { BrandName, ReSynapseMark } from "../../components/BrandMark.tsx";
import type { ComposerModel } from "../../../core/models/composer.ts";
import type { MailModel } from "../../../core/models/mail.ts";
import type { CategorySuggestionsModel } from "../../../core/models/category-suggestions.ts";
import { SettingsMenu } from "../../components/SettingsMenu.tsx";
import { showRoute } from "../../lib/surfaces.ts";
import {
  foldedSections as folded,
  sidebarCollapsed as collapsed,
  toggleSection,
  toggleSidebar,
} from "../../lib/sidebar-preferences.ts";
import { useLocation } from "preact-iso";
import { useServices } from "../../services.ts";
import { initials, titleCase } from "./format.ts";
import { singleKeyShortcuts } from "../../lib/keyboard-preferences.ts";

const PRODUCT = import.meta.env.VITE_PRODUCT_NAME;

const icons = {
  inbox: Inbox,
  sent: Send,
  scheduled: CalendarClock,
  drafts: FileText,
  spam: ShieldAlert,
  trash: Trash2,
};
const folders = ["inbox", "sent", "scheduled", "drafts", "spam", "trash"] as const;

export function MailNavigation({
  model,
  suggestions,
  composer,
  mobileNav,
  navigationRef,
  signOutOpen,
  newMessage,
  goFolder,
  openView,
  onPage,
  navigationLocked,
  signOut,
}: {
  model: MailModel;
  suggestions: CategorySuggestionsModel;
  composer: ComposerModel;
  mobileNav: Signal<boolean>;
  navigationRef: RefObject<HTMLDivElement | null>;
  signOutOpen: Signal<boolean>;
  newMessage: () => unknown;
  goFolder: (folder: string, category?: string) => void;
  /** Shows a mailbox view, returning to /app from another page in the shell. */
  openView: (view: "calendar" | "categories" | "domains" | "agents") => void;
  /** Another page (Team, Drive, …) fills the main column, so no mailbox view is current. */
  onPage: boolean;
  navigationLocked: ReadonlySignal<boolean>;
  signOut: () => Promise<void>;
}) {
  const { session, organizations, integrations } = useServices();
  const { path } = useLocation();
  const mailView = (view: string) => !onPage && model.view.value === view;
  // Before a workspace's first read starts, opening it resets the folder to Inbox.
  // Once that read is under way a folder choice sticks: the list refetches it.
  const opening = useComputed(() => model.status.value === "idle");
  return (
    <>
      <Show when={mobileNav}>
        <button
          class="nav-scrim"
          aria-label="Dismiss navigation"
          tabIndex={-1}
          onClick={() => (mobileNav.value = false)}
        />
      </Show>
      <div
        class="mail-nav"
        id="mail-navigation"
        ref={navigationRef}
        role={mobileNav.value ? "dialog" : "complementary"}
        aria-modal={mobileNav.value ? true : undefined}
        aria-label="Mailbox navigation"
      >
        <button
          class="nav-close icon-button"
          aria-label="Close navigation"
          onClick={() => (mobileNav.value = false)}
        >
          <X size={18} />
        </button>
        <div class="nav-brand-row">
          <a
            href="/app"
            class="brand"
            aria-label={`${PRODUCT} inbox`}
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              // The mark returns to the inbox from any view or page in the shell.
              event.preventDefault();
              event.stopPropagation();
              goFolder("inbox");
            }}
          >
            <ReSynapseMark size={30} />
            <span class="nav-label">
              <BrandName name={PRODUCT} />
            </span>
          </a>
          <button
            class="icon-button nav-collapse"
            aria-label={collapsed.value ? "Expand sidebar" : "Collapse sidebar"}
            title={collapsed.value ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!collapsed.value}
            aria-controls="mail-navigation"
            onClick={toggleSidebar}
          >
            {collapsed.value ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          </button>
        </div>
        {/* One workspace per person for now; switching appears only for older multi-workspace accounts. */}
        <Show when={() => organizations.organizations.value.length > 1}>
          <div class="workspace-picker">
            <span class="workspace-monogram">{initials(session.user.value?.name || "Me")}</span>
            <select
              aria-label="Organization"
              value={organizations.activeId.value || ""}
              disabled={organizations.busy.value || session.pending.value}
              onChange={(e) => void organizations.switchTo(e.currentTarget.value)}
            >
              <Show when={() => !organizations.activeId.value}>
                <option value="">Opening workspace…</option>
              </Show>
              <For each={organizations.organizations}>
                {(org) => <option value={org.id}>{org.name}</option>}
              </For>
            </select>
            <ChevronDown size={14} />
          </div>
        </Show>
        <button
          class="compose-button"
          aria-label="Compose"
          disabled={
            !model.mailboxes.value.length || !organizations.activeId.value || session.pending.value
          }
          onClick={() => newMessage()}
        >
          <PenLine size={17} aria-hidden="true" />
          <span class="nav-label">Compose</span>
          <Show when={singleKeyShortcuts}>
            <span class="key-hint nav-label" aria-hidden="true">
              C
            </span>
          </Show>
        </button>
        <nav class="folder-nav" aria-label="Mail folders">
          {folders.map((folder) => {
            const Icon = icons[folder];
            return (
              <button
                key={folder}
                aria-label={titleCase(folder)}
                aria-describedby={
                  folder === "inbox" && model.inboxUnread.value ? "inbox-unread" : undefined
                }
                aria-pressed={
                  mailView("mail") && model.folder.value === folder && !model.categoryId.value
                }
                class={
                  mailView("mail") && model.folder.value === folder && !model.categoryId.value
                    ? "active"
                    : ""
                }
                disabled={opening.value}
                title={collapsed.value ? titleCase(folder) : undefined}
                onClick={() => goFolder(folder)}
              >
                <Icon size={17} aria-hidden="true" />
                <span class="nav-label">{titleCase(folder)}</span>
                <Show when={() => folder === "inbox" && Boolean(model.inboxUnread.value)}>
                  <span class="nav-count" id="inbox-unread">
                    {model.inboxUnread}
                    <span class="sr-only"> unread</span>
                  </span>
                </Show>
              </button>
            );
          })}
        </nav>
        <div class="nav-section-label">
          <button
            class="nav-section-toggle"
            aria-expanded={!folded.value.has("categories")}
            aria-controls="nav-categories"
            onClick={() => toggleSection("categories")}
          >
            <ChevronRight size={13} aria-hidden="true" />
            Categories
          </button>
          <button
            aria-label="Manage categories"
            title="Manage categories"
            disabled={navigationLocked.value}
            onClick={() => openView("categories")}
          >
            <Plus size={15} />
          </button>
        </div>
        <Show when={() => collapsed.value || !folded.value.has("categories")}>
          <nav class="category-nav" id="nav-categories" aria-label="Categories">
            <For each={model.categories}>
              {(cat) => (
                <button
                  title={cat.name}
                  aria-pressed={model.categoryId.value === cat.id && mailView("mail")}
                  class={model.categoryId.value === cat.id && mailView("mail") ? "active" : ""}
                  onClick={() => goFolder("inbox", cat.id)}
                >
                  <span class={`category-dot ${cat.color}`} />
                  <span class="nav-label">{cat.name}</span>
                </button>
              )}
            </For>
            <For each={suggestions.suggestions}>
              {(suggestion) => (
                <button
                  class="category-suggested"
                  title={`Suggested: ${suggestion.name}`}
                  aria-label={`Suggested category ${suggestion.name}`}
                  disabled={navigationLocked.value}
                  onClick={() => openView("categories")}
                >
                  <span class={`category-dot suggested ${suggestion.color}`} />
                  <span class="nav-label">{suggestion.name}</span>
                  <span class="nav-label suggested-hint">Suggested</span>
                </button>
              )}
            </For>
          </nav>
        </Show>
        <div class="nav-section-label">
          <button
            class="nav-section-toggle"
            aria-expanded={!folded.value.has("apps")}
            aria-controls="nav-apps"
            onClick={() => toggleSection("apps")}
          >
            <ChevronRight size={13} aria-hidden="true" />
            Apps
          </button>
        </div>
        <Show when={() => collapsed.value || !folded.value.has("apps")}>
          <nav class="folder-nav" id="nav-apps" aria-label="Apps">
            <button
              disabled={navigationLocked.value}
              aria-pressed={mailView("calendar")}
              class={mailView("calendar") ? "active" : ""}
              title={collapsed.value ? "Calendar" : undefined}
              onClick={() => openView("calendar")}
            >
              <CalendarDays size={17} aria-hidden="true" />
              <span class="nav-label">Calendar</span>
            </button>
            <Show
              when={() =>
                showRoute("/app/tasks") &&
                integrations.workTabs.value.some((tab) => tab.id === "tasks")
              }
            >
              <a
                href="/app/tasks"
                aria-current={path === "/app/tasks" ? "page" : undefined}
                class={path === "/app/tasks" ? "active" : ""}
                title={collapsed.value ? "Tasks" : undefined}
                onClick={() => (mobileNav.value = false)}
              >
                <ListTodo size={17} aria-hidden="true" />
                <span class="nav-label">Tasks</span>
              </a>
            </Show>
            {showRoute("/app/drive") && (
              <a
                href="/app/drive"
                aria-current={path === "/app/drive" ? "page" : undefined}
                class={path === "/app/drive" ? "active" : ""}
                title={collapsed.value ? "Drive" : undefined}
                onClick={() => (mobileNav.value = false)}
              >
                <HardDrive size={17} aria-hidden="true" />
                <span class="nav-label">Drive</span>
              </a>
            )}
            {showRoute("/app/chat") && (
              <a
                href="/app/chat"
                aria-current={path === "/app/chat" ? "page" : undefined}
                class={path === "/app/chat" ? "active" : ""}
                title={collapsed.value ? "Chat" : undefined}
                onClick={() => (mobileNav.value = false)}
              >
                <MessageCircle size={17} aria-hidden="true" />
                <span class="nav-label">Chat</span>
              </a>
            )}
          </nav>
        </Show>
        <div class="nav-bottom">
          <div class="profile-row">
            <span class="profile-avatar" aria-hidden="true">
              {initials(session.user.value?.name || "Me")}
            </span>
            <div
              class="nav-label"
              title={`${session.user.value?.name ?? ""}\n${model.mailboxes.value[0]?.address ?? ""}`.trim()}
            >
              <strong>{session.user.value?.name}</strong>
              <small>{model.mailboxes.value[0]?.address || "Your personal inbox"}</small>
            </div>
            <SettingsMenu
              view={onPage ? undefined : model.view.value}
              disabled={navigationLocked.value}
              onSelectView={openView}
              onNavigate={() => (mobileNav.value = false)}
            />
            <button
              class="icon-button"
              aria-label="Sign out"
              title="Sign out"
              disabled={session.pending.value}
              onClick={() => {
                mobileNav.value = false;
                if (composer.dirty.peek()) signOutOpen.value = true;
                else void signOut();
              }}
            >
              <LogOut size={15} />
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
