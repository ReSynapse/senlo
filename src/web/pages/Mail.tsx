import type { ComponentChildren } from "preact";
import type { SuggestedMail } from "../../core/mail-suggestions.ts";
import { batch, useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { useLocation } from "preact-iso";
import { useEffect, useMemo, useRef } from "preact/hooks";
import { Menu } from "lucide-preact";
import { BootScreen, Loading } from "../components/Loading.tsx";
import { MailSendRecoveryModel } from "../../core/models/mail-send-recovery.ts";
import { SendIntentsModel } from "../../core/models/send-intents.ts";
import { HeldSendToast } from "../components/HeldSend.tsx";
import { AttachmentsModel } from "../../core/models/attachments.ts";
import { AppLinkModel } from "../../core/models/app-link.ts";
import {
  ComposerModel,
  compositionForMessage,
  forwardComposition,
  unsubscribeComposition,
  type Composition,
} from "../../core/models/composer.ts";
import { errorMessage } from "../../core/api/client.ts";
import { draftRecovery } from "../lib/draft-recovery.ts";
import { sendIntentRecovery } from "../lib/send-intent-recovery.ts";
import { surfaces } from "../lib/surfaces.ts";
import { CalendarModel } from "../../core/models/calendar.ts";
import { MailModel } from "../../core/models/mail.ts";
import { MailErasureReviewModel } from "../../core/models/mail-erasure-review.ts";
import type { CalendarEvent, Mail as Message } from "../../core/contracts/mail.ts";
import { mailLivePath } from "../../core/contracts/mail.ts";
import { SERVICE_POLICY } from "../../core/contracts/service-policy.ts";
import { createMailLive } from "../../core/mail-live.ts";
import { useServices } from "../services.ts";
import { MailConversationsModel } from "../../core/models/mail-conversations.ts";
import { registerWebMCP } from "../lib/webmcp.ts";

import { sidebarCollapsed } from "../lib/sidebar-preferences.ts";
import { PublicMailbox } from "../components/PublicMailbox.tsx";
import { MarketingLayout } from "../components/MarketingLayout.tsx";
import { VerifyEmailBanner } from "../components/VerifyEmailBanner.tsx";
import { ACCOUNT_PAGE, WORKSPACE_PAGES } from "./mail/workspace-pages.ts";
import { InWorkspaceShell, WorkspaceShell } from "../lib/workspace-shell.ts";
import { Dialog } from "./mail/Dialog.tsx";
import { ConfirmationDialog } from "../components/ConfirmationDialog.tsx";
import { Alert } from "../components/Alert.tsx";
import { MailNavigation } from "./mail/MailNavigation.tsx";
import { CategorySuggestionsModel } from "../../core/models/category-suggestions.ts";
import { CategoryAutomationsModel } from "../../core/models/category-automations.ts";
import { MailNotices } from "./mail/MailNotices.tsx";
import { MessageList } from "./mail/MessageList.tsx";
import { MessageReader } from "./mail/MessageReader.tsx";
import { revealMessage } from "./mail/reader-scroll.ts";
import { titleCase } from "./mail/format.ts";
import { lazyPage } from "../lib/lazy-page.ts";
import { mailboxFromSearch, mailboxHref, readerHref } from "../lib/reader-url.ts";
import { loadTemporal, withTemporal } from "../lib/temporal.ts";
import { singleKeyShortcuts } from "../lib/keyboard-preferences.ts";

// Views other than the inbox load when first opened. The inbox never calls
// Temporal; the calendar view and event editor wait for it.
const Domains = lazyPage(() => import("./Domains.tsx").then((m) => m.Domains));
const Agents = lazyPage(() => import("./mail/Agents.tsx").then((m) => m.Agents));
const Calendar = lazyPage(
  withTemporal(() => import("./mail/Calendar.tsx").then((m) => m.Calendar)),
);
const Categories = lazyPage(() => import("./mail/Categories.tsx").then((m) => m.Categories));
const EventComposer = lazyPage(
  withTemporal(() => import("./mail/EventComposer.tsx").then((m) => m.EventComposer)),
);

/** Settings pages and setup views: the page scrolls in one centred column while the rail stays. */
function SettingsView({ children }: { children: ComponentChildren }) {
  return (
    <div class="shell-page">
      <VerifyEmailBanner />
      <main class="settings-content">{children}</main>
    </div>
  );
}

export function Mail() {
  const { api, session, organizations, eventCreations, queries } = useServices();
  const { route, url, path } = useLocation();
  // Team, Forwarding, Drive, Account security and the like render in this shell's
  // main column; the mailbox views show only on /app.
  const Page = WORKSPACE_PAGES[path];
  const onPage = Boolean(Page);
  // Opened directly (an email link, sign-in or protection hand-off), Account security
  // stays a standalone page and the shell reads no workspace data, so a restricted
  // session never trips over mail or workspace requests. From the cog it joins the shell.
  const standalone = useSignal(path === ACCOUNT_PAGE);
  useEffect(() => {
    if (path !== ACCOUNT_PAGE) standalone.value = false;
  }, [path, standalone]);
  const compositionContext = useComputed(() => {
    const user = session.user.value?.id,
      workspace = organizations.activeId.value;
    return user && workspace ? `${user}:${workspace}` : null;
  });
  const deliveryContext = useComputed(() => {
    const key = compositionContext.value,
      role = organizations.myRole.value,
      signedIn = session.status.value === "signed-in",
      pending = session.pending.value,
      ready = organizations.status.value === "ready",
      switching = organizations.switching.value;
    return key && role && signedIn && !pending && ready && !switching ? `${key}:${role}` : null;
  });
  const model = useModel(() => new MailModel(api, deliveryContext, queries));
  // The address at load: its view applies on mount, its folder once the workspace opens
  // (sign-in resets the folder). Read once, before the mailbox effect rewrites it.
  const initialSearch = useRef(window.location.search);
  const restoreMailbox = useRef(
    path === "/app" && /[?&](folder|category|starred)=/.test(initialSearch.current)
      ? mailboxFromSearch(initialSearch.current)
      : null,
  );
  const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const categorySuggestions = useModel(() => new CategorySuggestionsModel(api, model));
  const categoryAutomations = useModel(
    () => new CategoryAutomationsModel(api, model, organizations.canManage),
  );
  const calendar = useModel(
    () => new CalendarModel(api, browserTimezone, undefined, eventCreations, "week"),
  );
  const appLink = useModel(() => new AppLinkModel(organizations, model, calendar));
  const linkQuery = useSignal<Record<string, string>>({});
  const linkHandled = useSignal("");
  const editingEvent = useSignal<CalendarEvent | null>(null),
    eventSource = useSignal<SuggestedMail | null>(null),
    eventPreset = useSignal<{ start: string; end: string } | null>(null),
    notionSource = useSignal<SuggestedMail | null>(null);
  function createCalendarEvent(
    source: SuggestedMail | null = null,
    preset: { start: string; end: string } | null = null,
  ) {
    if (eventOpen.peek()) {
      document.querySelector<HTMLElement>(".event-dialog input")?.focus();
      return;
    }
    editingEvent.value = null;
    eventSource.value = source;
    eventPreset.value = preset;
    eventOpen.value = true;
  }
  async function editCalendarEvent(event: CalendarEvent) {
    if (eventOpen.peek()) {
      document.querySelector<HTMLElement>(".event-dialog input")?.focus();
      return;
    }
    const current = await calendar.read(event.id);
    if (!current) model.error.value = calendar.error.peek();
    if (current) {
      editingEvent.value = current;
      eventSource.value = null;
      eventOpen.value = true;
    }
  }
  const navigationRef = useRef<HTMLDivElement>(null);
  const navigationReturnFocus = useRef<HTMLElement | null>(null);
  const sendIntents = useModel(
    () => new SendIntentsModel(api, model, sendIntentRecovery, () => crypto.randomUUID()),
  );
  const composer = useModel(
    () => new ComposerModel(model, draftRecovery, sendIntents, () => crypto.randomUUID()),
  );
  const readerSelection = useRef("");
  const autoReplyTarget = useRef("");
  const scrolledMessage = useRef("");
  const readerFiles = useModel(() => new AttachmentsModel(api));
  const draftFiles = useModel(() => new AttachmentsModel(api, () => crypto.randomUUID()));
  const mobileNav = useSignal(false),
    eventOpen = useSignal(false);
  useEffect(() => {
    readerSelection.current = "";
    appLink.cancel();
    eventOpen.value = false;
    editingEvent.value = null;
    eventSource.value = null;
    linkHandled.value = "";
    linkQuery.value = Object.fromEntries(new URLSearchParams(url.split("?")[1] || ""));
  }, [url, appLink, linkQuery, linkHandled, eventOpen, editingEvent, eventSource]);
  const navigationLocked = useComputed(() => eventOpen.value || Boolean(notionSource.value));
  const replacement = useSignal<Composition | null>(null);
  const signOutOpen = useSignal(false);
  const compose = composer.opened;
  const erasure = useModel(
    () => new MailErasureReviewModel(model, deliveryContext, organizations.activeId),
  );
  const forever = erasure.messageReview,
    emptying = erasure.folderReview;
  const conversations = useModel(() => new MailConversationsModel(api, model, model.readyContext));
  const replySource = useComputed(
    () =>
      conversations.messages.value.find((row) => row.id === composer.replyId.value) ||
      model.messages.value.find((row) => row.id === composer.replyId.value) ||
      null,
  );
  const earlierMessages = useComputed(() => {
    const rows = conversations.messages.value,
      selected = model.selectedId.value;
    const at = rows.findIndex((row) => row.id === selected);
    return at < 0 ? [] : rows.slice(0, at);
  });
  const laterMessages = useComputed(() => {
    const rows = conversations.messages.value,
      selected = model.selectedId.value;
    const at = rows.findIndex((row) => row.id === selected);
    return at < 0 ? [] : rows.slice(at + 1);
  });
  const replyTarget = useComputed(() => {
    if (model.view.value !== "mail" || model.busy.value) return "";
    // A draft opens straight into its editor: it needs no conversation to answer, and
    // waiting for one shows the read-only copy (or the previous editor) first.
    if (model.selected.value?.folder === "drafts") return `${model.selectedId.value}:draft`;
    return conversations.status.value === "ready"
      ? [model.selectedId.value, conversations.selected.value?.id].join(":")
      : "";
  });
  useSignalEffect(() => {
    const target = replyTarget.value;
    const context = deliveryContext.value;
    const message = model.selected.value;
    const filesBusy = draftFiles.busy.value;
    const saving = composer.saving.value;
    const selectedId = model.selectedId.value;
    const view = model.view.value;
    const deliveryBlocked = composer.deliveryBlocked.value;
    const active = composer.active.value;
    const dirty = composer.dirty.value;
    const navigationKey = composer.navigationKey.value;
    const selection = context && selectedId && view === "mail" ? `${context}:${selectedId}` : "";
    if (selection !== readerSelection.current) {
      readerSelection.current = selection;
      autoReplyTarget.current = "";
      scrolledMessage.current = "";
      // Opening other mail retires an untouched editor of another draft at once: left
      // open, it drops below the next message until that one's editor or reply bar arrives.
      if (selection && leavesDraftEditor(selectedId)) composer.close();
    }
    // Removing the selected mail also retires its untouched automatic reply bar.
    // Keep new mail, unsaved text, uncertain delivery and active file work visible.
    if (
      context &&
      !selectedId &&
      view === "mail" &&
      navigationKey &&
      navigationKey !== "new" &&
      // A forward is a new message; it has no selected mail to follow.
      !navigationKey.startsWith("forward:") &&
      composer.opened.peek() &&
      !dirty &&
      !saving &&
      !filesBusy &&
      !deliveryBlocked
    )
      composer.close();
    if (!selection || !target || !message) return;
    const identity = `${selection}:${message.folder === "drafts" ? `draft:${message.sendRevision}` : "message"}`;
    if (identity === autoReplyTarget.current || filesBusy || saving) return;
    const refreshedSelection = Boolean(autoReplyTarget.current);
    // A saved or explicitly closed editor stays closed on background revisions.
    // The reader still updates; Edit draft and navigation open the current version.
    if (refreshedSelection && message.folder === "drafts" && !composer.opened.peek()) {
      autoReplyTarget.current = identity;
      return;
    }
    // A background conversation regroup must never navigate/save dirty text.
    if (refreshedSelection && active && dirty) return;
    if (deliveryBlocked || (active && dirty && !navigationKey)) return;
    autoReplyTarget.current = identity;
    if (scrolledMessage.current !== selection) {
      scrolledMessage.current = selection;
      revealMessage();
    }
    // A sending/uncertain draft stays locked; it opens read-only with its send check.
    if (message.folder === "drafts" && message.deliveryState !== "idle") return;
    const latest = conversations.messages.peek().at(-1) || message;
    void newMessage(
      message.folder === "drafts" ? message : latest,
      message.folder === "drafts"
        ? false
        : (conversations.selected.peek()?.participants.length || 0) > 2
          ? "all"
          : true,
      false,
    );
  });
  useSignalEffect(() => {
    const view = model.view.value,
      opened = composer.opened.value,
      saving = composer.saving.value;
    if (view !== "mail" && opened && !saving) composer.close();
  });
  const deliveryRecovery = useModel(
    () =>
      new MailSendRecoveryModel(
        api,
        deliveryContext,
        model.selected,
        organizations.canManage,
        () => crypto.randomUUID(),
        model.acceptMessage,
      ),
  );
  useSignalEffect(() => {
    composer.setContext(compositionContext.value);
    sendIntents.setContext(deliveryContext.value ? compositionContext.value : null);
    replacement.value = null;
    signOutOpen.value = false;
  });
  useSignalEffect(() => {
    readerFiles.setContext(compositionContext.value, model.selectedId.value);
    draftFiles.setContext(
      compositionContext.value,
      compose.value ? (composer.draftId.value ?? null) : null,
    );
  });
  // The reader shows the same draft's files; follow the composer's edits.
  useSignalEffect(() => {
    const files = draftFiles.files.value;
    if (
      draftFiles.status.value === "ready" &&
      draftFiles.messageId.value &&
      draftFiles.messageId.value === readerFiles.messageId.value &&
      draftFiles.context.value === readerFiles.context.value
    )
      readerFiles.files.value = files;
  });
  const filesBlockSend = useComputed(
    () =>
      draftFiles.busy.value ||
      (Boolean(composer.draftId.value) && draftFiles.status.value !== "ready"),
  );
  useEffect(() => {
    const leave = (event: BeforeUnloadEvent) => {
      if (composer.dirty.peek()) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", leave);
    return () => window.removeEventListener("beforeunload", leave);
  }, [composer]);
  useEffect(() => {
    let lastRefresh = 0,
      pending = false,
      attempts = 0,
      retry: ReturnType<typeof setTimeout> | undefined,
      hiddenTimer: ReturnType<typeof setTimeout> | undefined,
      liveKey: string | null = null;
    // A return reads only past the cache's 30 s fresh window; a live signal always reads.
    const refresh = (signal = false) => {
      if (
        document.visibilityState !== "visible" ||
        window.location.pathname !== "/app" ||
        Date.now() - lastRefresh < 1_000 ||
        !deliveryContext.peek() ||
        model.view.peek() !== "mail" ||
        model.status.peek() !== "ready" ||
        model.busy.peek() ||
        model.listing.peek() ||
        model.refreshing.peek() ||
        composer.saving.peek() ||
        draftFiles.busy.peek()
      )
        return false;
      lastRefresh = Date.now();
      pending = false;
      void model.refreshMail(signal ? undefined : { ifStale: true });
      return true;
    };
    // A live signal waits out a save, upload or running read (about 30 s)
    // instead of being dropped; after that the next signal or return retries.
    const signalled = () => {
      pending = true;
      if (retry !== undefined) return;
      attempts = 0;
      const attempt = () => {
        retry = undefined;
        if (!pending || refresh(true) || ++attempts >= 20) return;
        retry = setTimeout(attempt, 1_500);
      };
      attempt();
    };
    const returned = () => (pending ? signalled() : refresh());
    // Live mail signals (ADR 0216): the socket follows the signed-in workspace
    // and closes after a minute in the background; returning refreshes anyway.
    const live = createMailLive({
      open: (events) => {
        const url = new URL(mailLivePath, window.location.href);
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        const socket = new WebSocket(url);
        socket.onopen = events.open;
        socket.onmessage = (event) => events.message(event.data);
        socket.onclose = socket.onerror = events.close;
        return {
          send: (data) => socket.send(data),
          close: () => {
            socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
            socket.close();
          },
        };
      },
      onChange: signalled,
      onReconnect: () => {
        if (Date.now() - lastRefresh > 5_000) signalled();
      },
    });
    const unsubscribe = deliveryContext.subscribe((key) => {
      if (key === liveKey) return;
      live.stop();
      liveKey = key;
      if (key && document.visibilityState === "visible") live.start();
    });
    // Back from sleep or a network change, a socket can look open while dead:
    // probe it at once rather than waiting for the next heartbeat.
    const resumed = () => {
      live.check();
      returned();
    };
    const visibility = () => {
      clearTimeout(hiddenTimer);
      if (document.visibilityState === "visible") {
        if (liveKey) live.start();
        live.check();
      } else hiddenTimer = setTimeout(live.stop, 60_000);
      returned();
    };
    window.addEventListener("focus", resumed);
    window.addEventListener("online", resumed);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      unsubscribe();
      live.stop();
      clearTimeout(retry);
      clearTimeout(hiddenTimer);
      window.removeEventListener("focus", resumed);
      window.removeEventListener("online", resumed);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [model, deliveryContext, composer, draftFiles]);
  const currentTitle = useComputed(() =>
    model.categoryId.value
      ? model.categories.value.find((c) => c.id === model.categoryId.value)?.name || "Inbox"
      : titleCase(model.folder.value),
  );
  const searchScope = useComputed(
    () =>
      (model.categoryId.value
        ? `${titleCase(model.folder.value)} · ${currentTitle.value}`
        : currentTitle.value) + (model.starredOnly.value ? " · Starred" : ""),
  );
  const emptyTitle = useComputed(() => {
    if (model.query.value.trim()) return "No matching conversations";
    if (model.categoryId.value) return `No conversations in ${currentTitle.value}`;
    if (model.starredOnly.value) return `No starred messages in ${currentTitle.value}`;
    return {
      inbox: "Your inbox is empty",
      sent: "No sent messages",
      scheduled: "Nothing scheduled",
      drafts: "No drafts",
      spam: "No spam",
      trash: "Your trash is empty",
    }[model.folder.value];
  });
  const emptyDescription = useComputed(() => {
    if (model.query.value.trim())
      return "Try a different name, address or phrase, or clear your search.";
    if (model.categoryId.value) return "Assign this category to a conversation to find it here.";
    if (model.starredOnly.value) return "Star a message in the reader to find it here later.";
    return {
      inbox: "New mail will appear here. You can also write a message.",
      sent: "Messages you send appear here.",
      scheduled: "Pick a time next to Send and the message waits here until then.",
      drafts: "Start a message and save a draft to pick it up later.",
      spam: `Messages marked as spam wait here for ${SERVICE_POLICY.spamRetentionDays} days before they’re deleted.`,
      trash: "Messages you move to trash appear here.",
    }[model.folder.value];
  });
  function clearSearch() {
    model.query.value = "";
    document.getElementById("mail-search")?.focus();
  }
  /** An untouched editor of another draft, which opening `id` retires. */
  function leavesDraftEditor(id: string | null) {
    const key = composer.navigationKey.peek();
    return Boolean(
      id &&
      key?.startsWith("draft:") &&
      key !== `draft:${id}` &&
      composer.opened.peek() &&
      !composer.dirty.peek() &&
      !composer.saving.peek() &&
      !draftFiles.busy.peek() &&
      !composer.deliveryBlocked.peek(),
    );
  }
  function openConversation(message: Message) {
    // The list row may carry only a preview of the body; edit the whole draft.
    const opened = model.selected.peek();
    if (opened?.id === message.id && opened.folder === "drafts")
      void newMessage(opened, false, false);
    // Swap editors in the same render as the reader: reader effects run a frame
    // later, so the previous draft's editor would drop below this message first,
    // and a draft would show its read-only copy before its editor.
    if (leavesDraftEditor(message.id)) composer.close();
    model.open(message);
    const draft = model.selected.peek();
    if (
      draft?.id === message.id &&
      draft.folder === "drafts" &&
      draft.deliveryState === "idle" &&
      !composer.dirty.peek() &&
      !composer.saving.peek() &&
      !model.busy.peek()
    )
      void newMessage(draft, false, false);
    const thread = conversations.descriptions.peek().get(message.id);
    if (thread?.linked)
      for (const member of model.messages.peek())
        if (
          member.id !== message.id &&
          member.unread &&
          member.folder !== "drafts" &&
          conversations.descriptions.peek().get(member.id)?.id === thread.id
        )
          void model.markRead(member.id);
    // On a phone the reader replaces the list; its back button takes focus once
    // the reader shows (a long message's body may still be on its way).
    focusReader.current = message.id;
  }
  const focusReader = useRef("");
  useSignalEffect(() => {
    const opened = model.selected.value?.id,
      opening = model.opening.value,
      id = focusReader.current;
    if (!id || (opened !== id && !opening)) return;
    requestAnimationFrame(() => {
      if (focusReader.current !== id || model.selectedId.peek() !== id) return;
      if (model.selected.peek()?.id === id) focusReader.current = "";
      if (window.matchMedia("(max-width: 760px)").matches)
        document.querySelector<HTMLElement>(".mobile-back")?.focus();
    });
  });
  function closeConversation() {
    const id = model.selectedId.peek();
    composer.close();
    model.selectedId.value = null;
    requestAnimationFrame(() => document.getElementById(`message-${id}`)?.focus());
  }
  useSignalEffect(() => {
    if (session.status.value === "signed-out" && path !== ACCOUNT_PAGE)
      route(
        `/sign-in?next=${encodeURIComponent(window.location.pathname + window.location.search)}`,
        true,
      );
    if (
      !standalone.value &&
      session.status.value === "signed-in" &&
      organizations.status.value === "idle" &&
      !organizations.busy.value
    )
      void organizations.load();
  });
  useSignalEffect(() => {
    const user = session.user.value?.id,
      status = session.status.value,
      pending = session.pending.value,
      workspace = organizations.activeId.value,
      authority = deliveryContext.value;
    if (!user || status !== "signed-in" || !workspace) {
      notionSource.value = null;
      model.reset();
      calendar.reset();
      return;
    }
    if (pending || !authority) {
      notionSource.value = null;
      model.suspend();
      calendar.reset();
      return;
    }
    if (workspace) {
      notionSource.value = null;
      model.selectedId.value = null;
      // A reload reopens the folder it showed (the address keeps it; see lib/reader-url.ts).
      const restore = restoreMailbox.current;
      restoreMailbox.current = null;
      if (restore && restore.view === "mail")
        batch(() => {
          model.folder.value = restore.folder;
          model.categoryId.value = restore.category;
          model.starredOnly.value = restore.starred;
        });
      calendar.reset();
      eventOpen.value = false;
      editingEvent.value = null;
      if (!appLink.busy.peek()) void model.load();
    }
  });
  useSignalEffect(() => {
    const input = linkQuery.value;
    const ready = session.status.value === "signed-in" && organizations.status.value === "ready";
    const key = JSON.stringify(input);
    if (ready && (input.workspace || input.mail || input.event) && linkHandled.peek() !== key) {
      linkHandled.value = key;
      void appLink.open(input);
    }
  });
  // Keep the open message in the address bar (lib/reader-url.ts) so a refresh reopens it.
  // replaceState leaves history and the router's url alone, so the link handler stays idle.
  // An effect, not a render read: selecting a message must not re-render the shell.
  const currentPath = useSignal(path);
  currentPath.value = path;
  const shownMail = useRef<string | null>(null);
  useSignalEffect(() => {
    const mailbox = {
      folder: model.folder.value,
      category: model.categoryId.value,
      starred: model.starredOnly.value,
      view: model.view.value,
    };
    // Wait until the workspace opens and restores the address's folder before writing it.
    if (currentPath.value !== "/app" || restoreMailbox.current) return;
    const next = mailboxHref(window.location.href, mailbox);
    if (next) history.replaceState(history.state, "", next);
  });
  useSignalEffect(() => {
    const openMail = model.view.value === "mail" ? model.selectedId.value : null;
    if (currentPath.value !== "/app") return;
    const linked = new URLSearchParams(window.location.search).get("mail");
    // Clear only a message this shell showed; a link that is still opening keeps its target.
    if (!openMail && (!shownMail.current || linked !== shownMail.current)) return;
    shownMail.current = openMail;
    const next = readerHref(window.location.href, openMail, organizations.activeId.peek());
    if (next) history.replaceState(history.state, "", next);
  });
  useSignalEffect(() => {
    const linkedEvent = appLink.event.value;
    if (linkedEvent) {
      editingEvent.value = linkedEvent;
      eventSource.value = null;
      eventOpen.value = true;
    }
  });
  useSignalEffect(() => {
    if (session.status.value === "signed-in" && organizations.activeId.value)
      return registerWebMCP(
        api,
        () => organizations.activeId.peek() || "",
        () => model.reloadCategories(),
        async () => {
          await loadTemporal();
          await calendar.load();
          await model.reloadLinkedEvents();
        },
        () => model.refreshMail(),
      );
  });
  // Saves recovered outside the event form (Event saves panel) refresh the views it would have.
  const createdEvents = useRef<Set<string> | null>(null);
  useSignalEffect(() => {
    const created = eventCreations.records.value
      .filter((record) => record.state === "created")
      .map((record) => record.id);
    const seen = createdEvents.current;
    createdEvents.current = new Set(created);
    if (!seen || !created.some((id) => !seen.has(id))) return;
    if (calendar.status.peek() !== "idle") void calendar.load();
    void model.reloadLinkedEvents();
  });
  useSignalEffect(() => {
    if (mobileNav.value) {
      navigationReturnFocus.current = document.activeElement as HTMLElement;
      navigationRef.current?.querySelector<HTMLElement>("button.nav-close")?.focus();
    } else if (navigationReturnFocus.current) {
      navigationReturnFocus.current.focus();
      navigationReturnFocus.current = null;
    }
  });
  // Shortcuts call the latest render's helpers; the listener is added once.
  const shortcuts = useRef({ newMessage, closeConversation });
  shortcuts.current = { newMessage, closeConversation };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // Escape on an open menu (settings, More actions, times) only closes the menu.
      if (document.querySelector("[popover]:popover-open")) return;
      if (mobileNav.peek()) {
        if (e.key === "Escape") {
          e.preventDefault();
          mobileNav.value = false;
        }
        if (e.key === "Tab") {
          const controls = [
            ...(navigationRef.current?.querySelectorAll<HTMLElement>(
              "a[href],button:not(:disabled),select:not(:disabled)",
            ) ?? []),
          ].filter((el) => el.getClientRects().length);
          const first = controls[0],
            last = controls.at(-1);
          if (
            (e.shiftKey && document.activeElement === first) ||
            (!e.shiftKey && document.activeElement === last)
          ) {
            e.preventDefault();
            (e.shiftKey ? last : first)?.focus();
          }
        }
        return;
      }
      // Shortcuts act on the mailbox; another page in this shell keeps its own keys.
      if (window.location.pathname !== "/app") return;
      // An untouched reply resting under the reader is not writing: keys still act on the mailbox.
      const writing =
        compose.peek() && Boolean(document.querySelector(".composition-pane:not(.reply-resting)"));
      if (e.key === "Escape" && writing) {
        e.preventDefault();
        const back = composeReturnFocus.current;
        composeReturnFocus.current = null;
        void composer.leave().then(
          (closed) =>
            // A failed save keeps the editor open with its error, so focus stays there.
            closed &&
            requestAnimationFrame(() => {
              if (back?.isConnected && back !== document.body) back.focus();
            }),
        );
        return;
      }
      if (
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        (e.target as HTMLElement).matches("input,textarea,select,[contenteditable=true]") ||
        writing ||
        eventOpen.peek() ||
        document.querySelector("dialog[open]")
      )
        return;
      // Letter keys can be turned off in Settings (voice control types them as words).
      if (!singleKeyShortcuts.peek() && (e.key === "c" || e.key === "/")) return;
      if (e.key === "c") {
        e.preventDefault();
        void shortcuts.current.newMessage();
      }
      if (e.key === "Escape") shortcuts.current.closeConversation();
      if (e.key === "/") {
        e.preventDefault();
        document.getElementById("mail-search")?.focus();
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [compose, composer, eventOpen, mobileNav]);
  useEffect(() => {
    const view = new URLSearchParams(initialSearch.current).get("view");
    if (view === "domains" || view === "calendar" || view === "agents" || view === "categories")
      model.view.value = view;
  }, [model]);
  // Where focus was before a new message opened, so Escape can hand it back.
  const composeReturnFocus = useRef<HTMLElement | null>(null);
  async function newMessage(
    message?: Message,
    isReply: boolean | "all" | "forward" | "unsubscribe" = false,
    focus = true,
  ) {
    // Forward and an unsubscribe message start fresh mail from the open message.
    const forward =
      (isReply === "forward" || isReply === "unsubscribe") && message ? message : null;
    if (!model.mailboxes.peek().length) return;
    if (focus)
      composeReturnFocus.current =
        !message && document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const selectedAtStart = model.selectedId.peek();
    if (focus) mobileNav.value = false;
    if (!message && composer.dirty.peek() && composer.navigationKey.peek() === "new") {
      composer.resume();
      return;
    }
    try {
      const input = forward
        ? isReply === "unsubscribe"
          ? unsubscribeComposition(forward, model.mailboxes.peek())
          : forwardComposition(forward, model.mailboxes.peek())
        : compositionForMessage(
            message,
            model.mailboxes.peek(),
            isReply === "all" ? "all" : isReply ? "reply" : false,
          );
      const key = forward
        ? `${isReply}:${forward.id}`
        : message
          ? message.folder === "drafts"
            ? `draft:${message.id}`
            : conversations.descriptions.peek().get(message.id)?.id ||
              conversations.selected.peek()?.id ||
              `mail:${message.id}`
          : "new";
      if (draftFiles.busy.peek()) return;
      // Reopening an owned idle draft permits editing while its retained send intent
      // still blocks dispatch until journal review or supersession.
      if (
        focus &&
        message?.folder === "drafts" &&
        message.deliveryState === "idle" &&
        composer.deliveryBlocked.peek() &&
        composer.draftId.peek() === message.id
      ) {
        if (!composer.start(input)) return;
        composer.bindNavigation(key);
      }
      if (
        message &&
        !forward &&
        composer.active.peek() &&
        !composer.navigationKey.peek() &&
        (composer.replyId.peek() === message.id || composer.draftId.peek() === message.id)
      )
        composer.bindNavigation(key);
      const sameConversation = composer.navigationKey.peek() === key;
      if (await composer.navigate(input, key)) {
        if (
          !focus &&
          (model.selectedId.peek() !== selectedAtStart || model.view.peek() !== "mail")
        ) {
          if (composer.navigationKey.peek() === key) composer.close();
          return;
        }
        if (focus && sameConversation && isReply && !forward)
          composer.retarget({
            to: input.to || "",
            cc: input.cc || "",
            replyId: message?.id || null,
          });
        if (focus) model.view.value = "mail";
        if (!message || forward) model.selectedId.value = null;
        // A fresh forward carries the original's files: it saves once, then
        // they are copied onto the draft. A resumed forward already has them.
        if (forward && !composer.draftId.peek())
          void draftFiles.carryForward(forward.id, async () =>
            composer.navigationKey.peek() === key &&
            !composer.draftId.peek() &&
            (await composer.save(false, true)) &&
            composer.navigationKey.peek() === key
              ? (composer.draftId.peek() ?? null)
              : null,
          );
        if (focus)
          requestAnimationFrame(() => {
            if (document.activeElement?.matches("input,textarea,select,[contenteditable=true]"))
              return;
            document
              .querySelector<HTMLElement>(
                message && !forward
                  ? ".composition-pane .message-editor"
                  : ".composition-pane input",
              )
              ?.focus();
          });
      }
    } catch (caught) {
      model.error.value = errorMessage(caught);
    }
  }
  async function signOut() {
    sendIntents.setContext(null);
    appLink.cancel();
    model.suspend();
    calendar.reset();
    if (await session.signOut()) {
      composer.logout();
      sendIntents.logout();
      // Account security shows its own signed-out view; elsewhere sign out leaves the app.
      if (path !== ACCOUNT_PAGE) route(surfaces.publicSite ? "/" : "/sign-in");
    } else {
      await model.load();
      if (model.view.peek() === "calendar") await calendar.load();
      model.error.value = session.error.peek() || "Could not sign out. Try again.";
    }
  }
  function goFolder(folder: string, category = "") {
    appLink.cancel();
    composer.close();
    model.folder.value = folder;
    model.categoryId.value = category;
    model.starredOnly.value = false;
    model.view.value = "mail";
    model.selectedId.value = null;
    mobileNav.value = false;
    leavePage();
  }
  /** Rail actions that show a mailbox view first return from another page to /app. */
  function leavePage() {
    if (onPage) route("/app");
  }
  function openView(view: "calendar" | "categories" | "domains" | "agents") {
    model.view.value = view;
    mobileNav.value = false;
    leavePage();
  }
  // Bound as a signal, so opening a message updates the class without re-rendering the shell.
  const pageOpen = useSignal(onPage);
  pageOpen.value = onPage;
  const shellClass = useComputed(
    () =>
      `mail-shell ${mobileNav.value ? "nav-open" : ""} ${sidebarCollapsed.value ? "nav-collapsed" : ""} ${!pageOpen.value && (model.selectedId.value || compose.value || eventOpen.value || notionSource.value) ? "has-selection" : ""}`,
  );
  // Settings pages in this shell report what the open mailbox should pick up.
  const shellActions = useMemo(
    () => ({
      signatureSaved: (id: string, signature: string, logo: string | null) =>
        model.setMailboxSignature(id, signature, logo),
    }),
    [model],
  );
  const workspaceFallback = (
    <div class="empty-inbox">
      {organizations.status.value === "error" ? (
        <p role="status">Your mail could not open.</p>
      ) : (
        <Loading label="Opening your mail…" />
      )}
      <Show when={organizations.error}>{(message) => <Alert>{message}</Alert>}</Show>
      <Show when={organizations.notice}>{(message) => <p>{message}</p>}</Show>
      <button
        class="secondary-button"
        disabled={
          organizations.busy.value ||
          organizations.status.value === "loading" ||
          session.pending.value
        }
        aria-busy={organizations.busy.value || undefined}
        onClick={() => void organizations.load()}
      >
        Try again
      </button>
    </div>
  );

  // Standalone or signed out, Account security keeps its public layout (sign-in
  // prompt, protection setup, account closure).
  if (
    path === ACCOUNT_PAGE &&
    Page &&
    (standalone.value ||
      session.status.value === "signed-out" ||
      session.status.value === "unavailable")
  )
    return (
      <MarketingLayout>
        <Page />
      </MarketingLayout>
    );

  return (
    <Show
      when={() => session.status.value === "signed-in"}
      fallback={
        session.status.value === "unavailable" ? (
          <BootScreen>
            <p role="alert">Couldn’t connect to your account.</p>
            <button class="secondary-button" onClick={() => void session.refresh()}>
              Try again
            </button>
          </BootScreen>
        ) : (
          <BootScreen label="Opening your mail…" />
        )
      }
    >
      <div class={shellClass}>
        <MailNavigation
          model={model}
          suggestions={categorySuggestions}
          composer={composer}
          mobileNav={mobileNav}
          navigationRef={navigationRef}
          signOutOpen={signOutOpen}
          newMessage={() => {
            leavePage();
            return newMessage();
          }}
          goFolder={goFolder}
          openView={openView}
          onPage={onPage}
          navigationLocked={navigationLocked}
          signOut={signOut}
        />
        <div class="mail-workspace" inert={mobileNav.value}>
          {/* Phones only: the rail is a drawer, so the bar holds its toggle. */}
          <header class="workspace-topbar">
            <button
              class="mobile-menu icon-button has-tip"
              aria-label="Toggle navigation"
              data-tip="Menu"
              aria-expanded={mobileNav.value}
              aria-controls="mail-navigation"
              onClick={() => (mobileNav.value = !mobileNav.value)}
            >
              <Menu size={18} />
            </button>
          </header>
          {Page ? (
            <SettingsView>
              <InWorkspaceShell.Provider value={true}>
                <WorkspaceShell.Provider value={shellActions}>
                  {path === ACCOUNT_PAGE ? (
                    <Page />
                  ) : (
                    <Show when={organizations.activeId} fallback={workspaceFallback}>
                      <Page />
                    </Show>
                  )}
                </WorkspaceShell.Provider>
              </InWorkspaceShell.Provider>
            </SettingsView>
          ) : (
            <Show when={organizations.activeId} fallback={workspaceFallback}>
              <HeldSendToast model={model} />
              <MailNotices
                model={model}
                composer={composer}
                appLink={appLink}
                sendIntents={sendIntents}
                eventOpen={eventOpen}
                replacement={replacement}
                openCalendar={() => openView("calendar")}
              />
              <Show
                when={() =>
                  model.view.value === "mail" &&
                  model.status.value === "ready" &&
                  !model.mailboxes.value.length
                }
              >
                <PublicMailbox reloadMail={model.load} />
              </Show>
              <Show
                when={() =>
                  model.view.value === "mail" &&
                  (model.status.value !== "ready" || model.mailboxes.value.length > 0)
                }
              >
                <main class="mail-columns">
                  <MessageList
                    model={model}
                    conversations={conversations}
                    currentTitle={currentTitle}
                    searchScope={searchScope}
                    emptyTitle={emptyTitle}
                    emptyDescription={emptyDescription}
                    reviewEmptyTrash={erasure.trash}
                    reviewEmptySpam={erasure.spam}
                    canErase={organizations.canManage}
                    automations={categoryAutomations}
                    clearSearch={clearSearch}
                    openConversation={openConversation}
                    newMessage={newMessage}
                  />
                  <MessageReader
                    model={model}
                    calendar={calendar}
                    composer={composer}
                    conversations={conversations}
                    earlierMessages={earlierMessages}
                    laterMessages={laterMessages}
                    compositionContext={compositionContext}
                    readerFiles={readerFiles}
                    draftFiles={draftFiles}
                    filesBlockSend={filesBlockSend}
                    deliveryRecovery={deliveryRecovery}
                    replySource={replySource}
                    reviewDeletion={erasure.message}
                    canErase={organizations.canManage}
                    notionSource={notionSource}
                    eventOpen={eventOpen}
                    editingEvent={editingEvent}
                    eventSource={eventSource}
                    closeConversation={closeConversation}
                    newMessage={newMessage}
                    createCalendarEvent={createCalendarEvent}
                    editCalendarEvent={editCalendarEvent}
                  />
                </main>
              </Show>
              <Show when={() => model.view.value === "calendar"}>
                <Calendar
                  key={organizations.activeId.value}
                  model={calendar}
                  onCreate={(preset) => createCalendarEvent(null, preset ?? null)}
                  onEdit={(event) => void editCalendarEvent(event)}
                  onSource={(id) => void model.openById(id)}
                  onChanged={() => void model.reloadLinkedEvents()}
                />
              </Show>
              {/* Setup views share the settings pages' centred column (see .settings-content). */}
              <Show when={() => model.view.value === "categories"}>
                <SettingsView>
                  <Categories
                    key={organizations.activeId.value}
                    model={model}
                    suggestions={categorySuggestions}
                    automations={categoryAutomations}
                  />
                </SettingsView>
              </Show>
              <Show when={() => model.view.value === "domains"}>
                <SettingsView>
                  <Domains reloadMail={model.load} mailboxes={model.mailboxes} />
                </SettingsView>
              </Show>
              <Show when={() => model.view.value === "agents"}>
                <SettingsView>
                  <Agents model={model} />
                </SettingsView>
              </Show>
            </Show>
          )}
        </div>
        <Show when={replacement}>
          {(input) => (
            <Dialog title="Keep your current draft?" close={() => (replacement.value = null)}>
              <p class="composer-status">Your current message has changes that aren’t saved.</p>
              <div class="dialog-actions recovery-actions">
                <button
                  class="quiet-button danger-text"
                  onClick={() => {
                    composer.discard();
                    replacement.value = null;
                    if (input.to !== undefined) composer.start(input);
                  }}
                >
                  Discard unsaved changes
                </button>
                <button
                  class="primary-button"
                  onClick={() => {
                    replacement.value = null;
                    composer.resume();
                  }}
                >
                  Resume draft
                </button>
              </div>
            </Dialog>
          )}
        </Show>
        <Show when={forever}>
          {(target) => (
            <ConfirmationDialog
              title="Delete this message forever?"
              confirmLabel="Delete forever"
              busyLabel="Deleting…"
              cancelLabel="Keep message"
              confirm={() => void erasure.confirm(target)}
              cancel={erasure.close}
              busy={model.busy.value}
              error={model.error.value}
              progress={model.notice.value}
            >
              <p>“{target.subject || "(No subject)"}” and its files will be gone for good.</p>
            </ConfirmationDialog>
          )}
        </Show>
        <Show when={emptying}>
          {(target) =>
            target.kind === "spam" ? (
              <ConfirmationDialog
                title="Empty spam?"
                confirmLabel="Empty spam"
                busyLabel="Deleting…"
                cancelLabel="Keep messages"
                confirm={() => void erasure.confirm(target)}
                cancel={erasure.close}
                busy={model.busy.value}
                error={model.error.value}
                progress={model.notice.value}
              >
                <p>Everything in Spam and its files will be gone for good.</p>
              </ConfirmationDialog>
            ) : (
              <ConfirmationDialog
                title="Empty trash?"
                confirmLabel="Empty trash"
                busyLabel="Deleting…"
                cancelLabel="Keep messages"
                confirm={() => void erasure.confirm(target)}
                cancel={erasure.close}
                busy={model.busy.value}
                error={model.error.value}
                progress={model.notice.value}
              >
                <p>Everything in Trash and its files will be gone for good.</p>
                <p>Mail still sending, or with a reply draft, stays.</p>
              </ConfirmationDialog>
            )
          }
        </Show>
        <Show when={signOutOpen}>
          <Dialog
            title="Save your draft before signing out?"
            close={() => {
              if (!composer.saving.peek()) signOutOpen.value = false;
            }}
          >
            <p class="composer-status">Signing out clears unsaved text from this browser.</p>
            <Show when={composer.error}>
              {(message) => (
                <div class="alert-slot">
                  <Alert>{message}</Alert>
                </div>
              )}
            </Show>
            <div class="dialog-actions recovery-actions">
              <button
                class="secondary-button"
                disabled={composer.saving.value}
                onClick={() => (signOutOpen.value = false)}
              >
                Keep working
              </button>
              <button
                class="quiet-button danger-text"
                disabled={composer.saving.value}
                onClick={() => void signOut()}
              >
                Discard and sign out
              </button>
              <button
                class="primary-button"
                disabled={!composer.canSave.value}
                aria-busy={composer.saving.value || undefined}
                onClick={async () => {
                  if (await composer.save()) await signOut();
                }}
              >
                Save draft and sign out
              </button>
            </div>
          </Dialog>
        </Show>
        <Show when={() => eventOpen.value && model.view.value !== "mail"}>
          <EventComposer
            model={calendar}
            existing={editingEvent.value}
            source={eventSource.value}
            preset={eventPreset.value}
            close={() => (eventOpen.value = false)}
            saved={() => void model.reloadLinkedEvents()}
          />
        </Show>
      </div>
    </Show>
  );
}
