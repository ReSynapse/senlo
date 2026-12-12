import {
  useComputed,
  useSignal,
  useSignalEffect,
  type ReadonlySignal,
  type Signal,
} from "@preact/signals";
import { For, Show, useLiveSignal } from "@preact/signals/utils";
import { useEffect, useRef } from "preact/hooks";
import {
  CalendarClock,
  Check,
  CloudOff,
  FileText,
  Inbox,
  ListChecks,
  Mail as MailIcon,
  MailOpen,
  PenLine,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Star,
  Tag,
  Trash2,
  X,
} from "lucide-preact";
import { ActionMenu } from "../../components/ActionMenu.tsx";
import { CategoryAutomationMenu } from "./Categories.tsx";
import type { CategoryAutomationsModel } from "../../../core/models/category-automations.ts";
import type { Mail as Message } from "../../../core/contracts/mail.ts";
import { looksLikePerson, personTone, rowPerson } from "../../../core/mail-stream.ts";
import type { MailConversationsModel } from "../../../core/models/mail-conversations.ts";
import type { MailModel } from "../../../core/models/mail.ts";
import { initials, rowDateLabel } from "./format.ts";
import { MessageRowsSkeleton, RefreshPill } from "../../components/Loading.tsx";
import { formatStorageBytes, SERVICE_POLICY } from "../../../core/contracts/service-policy.ts";
import { splitQuotedReply } from "../../../core/mail-quote.ts";
import { plainTextOf } from "../../../core/mail-text.ts";
import { MAIL_SEARCH_OPERATORS } from "../../../core/mail-search.ts";
import { singleKeyShortcuts } from "../../lib/keyboard-preferences.ts";
import { usePressed } from "../../lib/pressed.ts";
import { settle, slide, trackSwipe, unslide } from "../../lib/swipe.ts";

const emptyIcons = {
  inbox: Inbox,
  sent: Send,
  scheduled: CalendarClock,
  drafts: FileText,
  spam: ShieldAlert,
  trash: Trash2,
};

export function MessageList({
  model,
  conversations,
  currentTitle,
  searchScope,
  emptyTitle,
  emptyDescription,
  reviewEmptyTrash,
  reviewEmptySpam,
  canErase,
  automations,
  clearSearch,
  openConversation,
  newMessage,
}: {
  model: MailModel;
  conversations: MailConversationsModel;
  currentTitle: ReadonlySignal<string>;
  searchScope: ReadonlySignal<string>;
  emptyTitle: ReadonlySignal<string | undefined>;
  emptyDescription: ReadonlySignal<string | undefined>;
  reviewEmptyTrash: () => void;
  reviewEmptySpam: () => void;
  /** Only owners and admins erase shared mail forever (ADR 0148). */
  canErase: ReadonlySignal<boolean>;
  automations: CategoryAutomationsModel;
  clearSearch: () => void;
  openConversation: (message: Message) => void;
  newMessage: () => unknown;
}) {
  // A conversation row reads as unread while any loaded member is unread.
  const unreadThreads = useComputed(() => {
    const ids = new Set<string>();
    for (const m of model.messages.value) {
      const thread = conversations.descriptions.value.get(m.id);
      if (m.unread && thread?.linked && m.folder !== "drafts") ids.add(thread.id);
    }
    return ids;
  });
  const selectedThread = useComputed(() => conversations.selected.value?.id ?? null);
  // Checked rows, by the id of the row's message. A new view starts empty.
  const checked = useSignal<ReadonlySet<string>>(new Set());
  const lastChecked = useSignal<string | null>(null);
  // Select mode: the bar shows before anything is checked and a row click checks it.
  const selectMode = useSignal(false);
  // The list shares the mailbox's one busy flag; only the button that started the work spins.
  const pressed = usePressed();
  useSignalEffect(() => {
    void [model.folder.value, model.categoryId.value, model.starredOnly.value, model.query.value];
    void model.readyContext.value;
    checked.value = new Set();
    lastChecked.value = null;
    selectMode.value = false;
  });
  // Rows that left the list (moved, trashed) drop out of the selection.
  const shownChecked = useComputed(() => {
    const ids = checked.value,
      rows = conversations.summaries.value;
    return ids.size ? rows.filter((row) => ids.has(row.id)) : ([] as Message[]);
  });
  const selecting = useComputed(() => selectMode.value || shownChecked.value.length > 0);
  const selectable = useComputed(() => model.folder.value !== "drafts");
  const emptyLabel = useComputed(() =>
    model.folder.value === "spam" ? "Empty spam" : "Empty trash",
  );
  const category = useComputed(() =>
    model.categories.value.find((c) => c.id === model.categoryId.value),
  );
  // An empty view shows the icon of what it is: the folder's rail icon, a star, a tag or search.
  const EmptyIcon = model.query.value.trim()
    ? Search
    : model.categoryId.value
      ? Tag
      : model.starredOnly.value
        ? Star
        : (emptyIcons[model.folder.value as keyof typeof emptyIcons] ?? Inbox);
  return (
    <section
      class={`message-list ${selecting.value ? "is-selecting" : ""}`}
      aria-label="Messages"
      onKeyDown={(e) => {
        if (e.key === "Escape" && (checked.peek().size || selectMode.peek())) {
          e.stopPropagation();
          checked.value = new Set();
          selectMode.value = false;
          document.querySelector<HTMLElement>(".message-rows .message-row")?.focus();
        }
      }}
    >
      <div class="list-controls">
        <Show when={selecting}>
          <BulkBar
            model={model}
            conversations={conversations}
            rows={shownChecked}
            checked={checked}
            selectMode={selectMode}
          />
        </Show>
        <div class="list-heading">
          <div>
            <h1>{currentTitle}</h1>
            <Show when={category}>
              {(cat) => (
                <span class="list-subtitle">
                  <CategoryAutomationMenu cat={cat} model={model} automations={automations} />
                </span>
              )}
            </Show>
            <Show when={() => model.starredOnly.value && !model.categoryId.value}>
              <span class="list-subtitle">Starred only</span>
            </Show>
            <Show when={() => model.folder.value === "trash" && !canErase.value}>
              <span class="list-subtitle">Deleting forever isn’t available here.</span>
            </Show>
          </div>
          <div class="list-heading-actions">
            <Show
              when={() =>
                canErase.value &&
                (model.folder.value === "trash" || model.folder.value === "spam") &&
                !model.starredOnly.value &&
                model.filtered.value.length > 0
              }
            >
              {/* Phones keep the title whole: the label folds into a tipped icon. */}
              <button
                class="secondary-button empty-trash-button has-tip"
                data-tip={emptyLabel}
                // The phone tip's text would otherwise repeat in the name.
                aria-label={emptyLabel}
                disabled={model.busy.value}
                onClick={() => {
                  if (model.folder.peek() === "spam") reviewEmptySpam();
                  else reviewEmptyTrash();
                }}
              >
                <Trash2 size={16} aria-hidden="true" />
                <span class="empty-trash-label">{emptyLabel}</span>
              </button>
            </Show>
            <Show when={() => selectable.value && conversations.summaries.value.length > 0}>
              <button
                class="icon-button has-tip"
                aria-label="Select conversations"
                data-tip="Select"
                onClick={() => (selectMode.value = true)}
              >
                <ListChecks size={18} />
              </button>
            </Show>
            <button
              class={`icon-button has-tip ${model.starredOnly.value ? "is-starred" : ""}`}
              aria-label="Starred only"
              aria-pressed={model.starredOnly.value}
              data-tip={model.starredOnly.value ? "Show all" : "Starred only"}
              onClick={() => {
                model.starredOnly.value = !model.starredOnly.peek();
                model.selectedId.value = null;
              }}
            >
              <Star size={18} fill={model.starredOnly.value ? "currentColor" : "none"} />
            </button>
            <button
              class="icon-button has-tip"
              aria-label="Refresh messages"
              data-tip="Refresh"
              disabled={
                model.status.value === "loading" || model.busy.value || model.refreshing.value
              }
              aria-busy={model.refreshing.value || undefined}
              onClick={() => {
                model.error.value = null;
                void (model.status.peek() === "ready" ? model.refreshMail() : model.load());
              }}
            >
              <RefreshCw size={18} />
            </button>
          </div>
        </div>
        <StorageNotice model={model} />
        <div class="mail-search-group" role="search" aria-label="Mailbox search">
          <label class="search-label sr-only" for="mail-search">
            Search mail
          </label>
          <div class="mail-search">
            {/* Pointer users see the operators on hover; screen readers hear them below. */}
            <span class="search-help has-tip" data-tip={SEARCH_TIP} aria-hidden="true">
              <Search size={16} />
            </span>
            <input
              id="mail-search"
              type="search"
              aria-label="Search mail"
              aria-describedby="mail-search-scope"
              placeholder="Name, address or phrase"
              value={model.query.value}
              onInput={(e) => (model.query.value = e.currentTarget.value)}
              // Escape clears the search first, then leaves the field.
              onKeyDown={(e) => {
                if (e.key !== "Escape") return;
                e.preventDefault();
                if (model.query.value) clearSearch();
                else e.currentTarget.blur();
              }}
            />
            <Show
              when={() => Boolean(model.query.value)}
              fallback={
                singleKeyShortcuts.value ? (
                  <span class="key-hint" aria-hidden="true">
                    /
                  </span>
                ) : null
              }
            >
              <button
                type="button"
                class="icon-button search-clear has-tip"
                aria-label="Clear search"
                data-tip="Clear"
                onClick={clearSearch}
              >
                <X size={16} />
              </button>
            </Show>
          </div>
          {/* Scope and count share one quiet line; an empty result leaves the count to the
              empty state below (screen readers still hear it). */}
          <div class="search-status">
            <p id="mail-search-scope" class="sr-only">
              Searching in {searchScope}
            </p>
            <p id="mail-search-tips" class="sr-only">
              Narrow with {MAIL_SEARCH_OPERATORS.join(", ")}.
            </p>
            <span
              class={`search-count ${
                model.query.value &&
                (model.listing.value || conversations.summaries.value.length > 0)
                  ? ""
                  : "sr-only"
              }`}
              role="status"
              aria-live="polite"
            >
              {model.listing.value
                ? "Searching…"
                : `${conversations.summaries.value.length} ${conversations.summaries.value.length === 1 ? "result" : "results"}${model.nextCursor.value ? " · more available" : ""}`}
            </span>
            <span
              class={`search-scope ${
                model.query.value &&
                !model.listing.value &&
                conversations.summaries.value.length > 0
                  ? ""
                  : "sr-only"
              }`}
              aria-hidden="true"
            >
              in {searchScope}
            </span>
          </div>
        </div>
        <Show
          when={() =>
            model.filtered.value.length > 0 && (model.listing.value || model.refreshing.value)
          }
        >
          <RefreshPill
            label={model.listing.value ? "Updating" : "Checking for new mail"}
            announce={!model.listing.value}
          />
        </Show>
      </div>
      <Show
        when={() => model.status.value !== "loading"}
        fallback={<MessageRowsSkeleton label="Loading your messages…" />}
      >
        <Show
          when={() => model.filtered.value.length > 0 || model.listing.value}
          fallback={
            model.status.value === "error" ? (
              // A failed read is not an empty folder: say so, and offer the one way forward.
              <div class="empty-inbox">
                <CloudOff size={32} strokeWidth={1.3} />
                <h2>Couldn’t load your mail</h2>
                <p role="alert">{model.error.value || "Check your connection, then try again."}</p>
                <button
                  class="secondary-button"
                  disabled={model.busy.value}
                  onClick={() => {
                    model.error.value = null;
                    void model.load();
                  }}
                >
                  Try again
                </button>
              </div>
            ) : (
              <div class="empty-inbox">
                <EmptyIcon size={32} strokeWidth={1.3} />
                <h2>{emptyTitle}</h2>
                <p>{emptyDescription}</p>
                <Show
                  when={() =>
                    !model.query.value && !model.categoryId.value && model.folder.value === "drafts"
                  }
                >
                  <button
                    class="secondary-button"
                    disabled={!model.mailboxes.value.length}
                    onClick={() => newMessage()}
                  >
                    Write a message
                  </button>
                </Show>
                <Show
                  when={() =>
                    !model.messages.value.length &&
                    !model.query.value &&
                    !model.categoryId.value &&
                    !model.starredOnly.value &&
                    model.folder.value === "inbox" &&
                    model.deliveryMode.value === "local"
                  }
                >
                  <button
                    class="secondary-button"
                    onClick={() => void pressed.press("demo", () => model.demo())}
                    disabled={model.busy.value}
                    aria-busy={pressed.busy("demo", model.busy.value) || undefined}
                  >
                    Explore sample mail
                  </button>
                  <small>Clearly labeled demo conversations.</small>
                </Show>
              </div>
            )
          }
        >
          <Show when={() => model.listing.value && !model.filtered.value.length}>
            <MessageRowsSkeleton label="Loading conversations…" />
          </Show>
          <div
            class={`message-rows ${model.listing.value && model.filtered.value.length ? "is-stale" : ""}`}
            aria-busy={model.listing.value}
          >
            <For each={conversations.summaries} getKey={(m) => m.id}>
              {(message) => (
                <MessageRow
                  message={message}
                  model={model}
                  conversations={conversations}
                  selectedThread={selectedThread}
                  unreadThreads={unreadThreads}
                  openConversation={openConversation}
                  checked={checked}
                  lastChecked={lastChecked}
                  selecting={selecting}
                  selectable={selectable.value}
                />
              )}
            </For>
          </div>
        </Show>
        <Show when={model.nextCursor}>
          <button
            class="load-more"
            onClick={() => void pressed.press("more", () => model.more())}
            disabled={model.busy.value}
            aria-busy={pressed.busy("more", model.busy.value) || undefined}
          >
            Load older messages
          </button>
        </Show>
      </Show>
      {/* Phones only: the rail is a drawer, so writing starts from the list. */}
      <button
        type="button"
        class="compose-fab"
        aria-label="New message"
        onClick={() => newMessage()}
      >
        <PenLine size={20} aria-hidden="true" />
      </button>
    </section>
  );
}

/**
 * One conversation row. Selection, unread state and category are computed per
 * row, so opening a message re-renders the two rows that changed, not the list.
 */
function MessageRow({
  message,
  model,
  conversations,
  selectedThread,
  unreadThreads,
  openConversation,
  checked,
  lastChecked,
  selecting,
  selectable,
}: {
  message: Message;
  model: MailModel;
  conversations: MailConversationsModel;
  selectedThread: ReadonlySignal<string | null>;
  unreadThreads: ReadonlySignal<Set<string>>;
  openConversation: (message: Message) => void;
  checked: Signal<ReadonlySet<string>>;
  lastChecked: Signal<string | null>;
  selecting: ReadonlySignal<boolean>;
  selectable: boolean;
}) {
  // The same keyed row receives a new message object when its flags change.
  const row = useLiveSignal(message);
  const selected = useComputed(() => {
    const id = row.value.id,
      thread = selectedThread.value,
      chosen = model.selectedId.value,
      own = conversations.descriptions.value.get(id)?.id;
    return chosen === id || Boolean(thread && own === thread);
  });
  const unread = useComputed(() => {
    const current = row.value,
      threads = unreadThreads.value,
      thread = conversations.descriptions.value.get(current.id);
    return (
      current.unread ||
      Boolean(thread?.linked && current.folder !== "drafts" && threads.has(thread.id))
    );
  });
  const category = useComputed(() => {
    const id = row.value.categoryId;
    return model.categories.value.find((c) => c.id === id);
  });
  const isChecked = useComputed(() => checked.value.has(row.value.id));
  const cat = category.value;
  const person = rowPerson(message);
  // Shift extends from the last checked row, as in a file list.
  function toggle(shift: boolean) {
    const id = row.peek().id,
      rows = conversations.summaries.peek(),
      // Rows that left the list do not come back checked.
      next = new Set(rows.filter((r) => checked.peek().has(r.id)).map((r) => r.id)),
      from = lastChecked.peek(),
      a = from ? rows.findIndex((r) => r.id === from) : -1,
      b = rows.findIndex((r) => r.id === id);
    // A range takes the state of the row it starts from.
    const on = shift && a >= 0 ? next.has(from!) : !next.has(id);
    const range = shift && a >= 0 && b >= 0 ? rows.slice(Math.min(a, b), Math.max(a, b) + 1) : [];
    for (const r of range.length ? range : [row.peek()]) {
      if (on) next.add(r.id);
      else next.delete(r.id);
    }
    checked.value = next;
    lastChecked.value = id;
  }
  // Swiping a row right moves its conversation to Trash; the notice offers Undo.
  const slot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = slot.current,
      surface = el?.querySelector<HTMLElement>(".message-row");
    if (!el || !surface) return;
    return trackSwipe(el, {
      enabled: () =>
        model.folder.peek() !== "trash" && !(selectable && selecting.peek()) && !model.busy.peek(),
      width: () => el.offsetWidth,
      move: (dx) => {
        el.classList.add("is-swiped");
        slide(surface, dx);
      },
      end: (commit) => {
        if (!commit) return settle(surface, 0, () => el.classList.remove("is-swiped"));
        settle(surface, "100%", async () => {
          const ids = conversationMessageIds(model, conversations, [row.peek()]);
          await model.bulkPatch(ids, { folder: "trash" });
          // A moved row leaves the list; a refused or skipped one comes back.
          requestAnimationFrame(() => {
            if (!el.isConnected) return;
            unslide(surface);
            el.classList.remove("is-swiped");
          });
        });
      },
    });
  }, [model, conversations, selectable, selecting, row]);
  return (
    <div ref={slot} class={`message-row-slot ${isChecked.value ? "is-checked" : ""}`}>
      <span class="row-swipe-action" aria-hidden="true">
        <Trash2 size={18} />
        Trash
      </span>
      {selectable ? (
        <button
          type="button"
          class="row-check"
          role="checkbox"
          aria-checked={isChecked.value}
          aria-label={`Select ${message.subject || "(No subject)"}`}
          onClick={(e) => toggle(e.shiftKey)}
        >
          <Check size={16} strokeWidth={2.5} aria-hidden="true" />
        </button>
      ) : null}
      <button
        id={`message-${message.id}`}
        class={`message-row ${selected.value ? "selected" : ""} ${unread.value ? "unread" : ""}`}
        // While selecting, a row click checks the row instead of opening it.
        onClick={(e) =>
          selectable && selecting.peek() ? toggle(e.shiftKey) : openConversation(message)
        }
        aria-label={`Read ${message.subject || "(No subject)"}`}
        aria-pressed={selected.value}
        aria-describedby={`message-state-${message.id}`}
      >
        <span id={`message-state-${message.id}`} class="sr-only">
          {unread.value ? "Unread" : "Read"}
          {message.starred ? ", starred" : ""}
        </span>
        <span
          class={`sender-avatar ${person.address ? personTone(person.address) : "no-recipient"} ${
            !person.recipient && !looksLikePerson(person.name, person.address) ? "is-service" : ""
          }`}
          aria-hidden="true"
        >
          {person.address ? initials(person.name) : "?"}
        </span>
        <span class="message-row-content">
          {/* Who, their tags and when; then the subject and the preview each get a whole line. */}
          <span class="message-row-top">
            <strong>
              {person.recipient ? <span class="row-to">To </span> : null}
              <Highlight text={person.label} query={model.searchText.value} />
            </strong>
            <span class="message-row-foot">
              {message.starred ? (
                <Star class="is-starred" size={12} fill="currentColor" aria-hidden="true" />
              ) : null}
              {cat ? (
                // A tinted tag, not a dot: a dot here reads as "unread".
                <span class={`category-label ${cat.color}`}>{cat.name}</span>
              ) : null}
            </span>
            <time dateTime={message.receivedAt}>{rowDateLabel(message.receivedAt)}</time>
          </span>
          <span class="message-subject">
            <Highlight text={message.subject || "(No subject)"} query={model.searchText.value} />
          </span>
          <span class="message-preview">
            <Highlight text={rowPreview(message)} query={model.searchText.value} />
          </span>
        </span>
        {unread.value ? <span class="unread-dot" /> : null}
      </button>
    </div>
  );
}

const SEARCH_TIP = MAIL_SEARCH_OPERATORS.join("\n");

/** Marks where a search phrase appears in a row's text, ignoring case. */
function Highlight({ text, query }: { text: string; query: string }) {
  const needle = query.trim().toLowerCase();
  if (needle.length < 2) return <>{text}</>;
  const parts: (string | preact.JSX.Element)[] = [];
  const lower = text.toLowerCase();
  let from = 0;
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, from)) {
    if (at > from) parts.push(text.slice(from, at));
    parts.push(<mark key={at}>{text.slice(at, at + needle.length)}</mark>);
    from = at + needle.length;
  }
  if (!parts.length) return <>{text}</>;
  if (from < text.length) parts.push(text.slice(from));
  return <>{parts}</>;
}

/** Every loaded message of each row's conversation, like opening it would cover. */
function conversationMessageIds(
  model: MailModel,
  conversations: MailConversationsModel,
  rows: readonly Message[],
) {
  const threads = new Set<string>(),
    ids = new Set<string>();
  for (const row of rows) {
    const d = conversations.descriptions.peek().get(row.id);
    ids.add(row.id);
    if (d?.linked && row.folder !== "drafts") threads.add(d.id);
  }
  for (const m of model.filtered.peek())
    if (threads.has(conversations.descriptions.peek().get(m.id)?.id ?? "")) ids.add(m.id);
  return [...ids];
}

/**
 * Replaces the list heading while rows are checked. Each action covers every
 * loaded message of each checked conversation, like opening it would.
 */
function BulkBar({
  model,
  conversations,
  rows,
  checked,
  selectMode,
}: {
  model: MailModel;
  conversations: MailConversationsModel;
  rows: ReadonlySignal<Message[]>;
  checked: Signal<ReadonlySet<string>>;
  selectMode: Signal<boolean>;
}) {
  const folder = model.folder.value;
  const targets = () => conversationMessageIds(model, conversations, rows.peek());
  const anyUnread = useComputed(() => rows.value.some((r) => r.unread));
  const pressed = usePressed();
  // The bar unmounts when the selection empties; focus returns to the list.
  function clear() {
    checked.value = new Set();
    selectMode.value = false;
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>(".message-rows .message-row")?.focus(),
    );
  }
  async function apply(body: Parameters<MailModel["patch"]>[1]) {
    if ((await model.bulkPatch(targets(), body)) !== null) clear();
  }
  // Each message carries its own classification revision, so they are confirmed one
  // by one; the first refusal stops and keeps the rest selected.
  async function notSpam() {
    const ids = new Set(targets());
    for (const message of model.filtered.peek())
      if (ids.has(message.id) && message.folder === "spam")
        if (!(await model.setSpam(message, "not_spam"))) return;
    clear();
  }
  const count = rows.value.length,
    all = conversations.summaries.value,
    allChecked = count > 0 && count === all.length,
    working = model.busy.value,
    busy = working || count === 0;
  return (
    <div class="bulk-bar" role="toolbar" aria-label="Selected conversations">
      <button
        type="button"
        class="row-check bulk-all"
        role="checkbox"
        aria-checked={allChecked ? "true" : count ? "mixed" : "false"}
        aria-label={allChecked ? "Clear selection" : "Select all loaded"}
        onClick={() => (allChecked ? clear() : (checked.value = new Set(all.map((r) => r.id))))}
      >
        <Check size={16} strokeWidth={2.5} aria-hidden="true" />
      </button>
      <strong class="bulk-count" aria-live="polite">
        {count ? `${count} selected` : "Select messages"}
      </strong>
      <div class="bulk-actions">
        {folder === "spam" ? (
          <button
            class="secondary-button"
            disabled={busy}
            aria-busy={pressed.busy("spam", working) || undefined}
            onClick={() => void pressed.press("spam", () => notSpam())}
          >
            Not spam
          </button>
        ) : null}
        {folder !== "trash" ? (
          <button
            class="icon-button has-tip"
            aria-label="Move to trash"
            data-tip="Move to trash"
            disabled={busy}
            aria-busy={pressed.busy("trash", working) || undefined}
            onClick={() => void pressed.press("trash", () => apply({ folder: "trash" }))}
          >
            <Trash2 size={18} />
          </button>
        ) : null}
        <button
          class="icon-button has-tip"
          aria-label={anyUnread.value ? "Mark read" : "Mark unread"}
          data-tip={anyUnread.value ? "Mark read" : "Mark unread"}
          disabled={busy}
          aria-busy={pressed.busy("read", working) || undefined}
          onClick={() => void pressed.press("read", () => apply({ unread: !anyUnread.peek() }))}
        >
          {anyUnread.value ? <MailOpen size={18} /> : <MailIcon size={18} />}
        </button>
        {count > 0 && folder !== "spam" && model.categories.value.length ? (
          <ActionMenu
            label="Category"
            icon={<Tag size={18} aria-hidden="true" />}
            class="bulk-category"
            busy={pressed.busy("category", working)}
          >
            {(close) => (
              <>
                {model.categories.value.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    disabled={model.busy.value}
                    onClick={() => {
                      close();
                      void pressed.press("category", () => apply({ categoryId: cat.id }));
                    }}
                  >
                    <span class={`category-dot ${cat.color}`} aria-hidden="true" />
                    {cat.name}
                  </button>
                ))}
                <hr />
                <button
                  type="button"
                  disabled={model.busy.value}
                  onClick={() => {
                    close();
                    void pressed.press("category", () => apply({ categoryId: null }));
                  }}
                >
                  <Tag size={14} aria-hidden="true" />
                  No category
                </button>
              </>
            )}
          </ActionMenu>
        ) : null}
        <button
          class="icon-button has-tip"
          aria-label="Clear selection"
          data-tip="Clear"
          onClick={clear}
        >
          <X size={18} />
        </button>
      </div>
    </div>
  );
}

/** The reply part of the body on one line; the row clips it with an ellipsis. */
export function rowPreview(message: Message) {
  return plainTextOf(splitQuotedReply(message.text.slice(0, PREVIEW_SOURCE_CHARS)).reply)
    .replace(/\s+/g, " ")
    .slice(0, PREVIEW_CHARS);
}
// Enough text for the widest row; longer bodies only cost layout.
const PREVIEW_CHARS = 240;
const PREVIEW_SOURCE_CHARS = 4000;

/** Shown from the warning threshold; a full workspace bounces new mail. */
function StorageNotice({ model }: { model: MailModel }) {
  const usage = model.storage.value;
  if (!usage || usage.usedBytes < usage.quotaBytes * SERVICE_POLICY.storageWarningRatio)
    return null;
  const full = usage.usedBytes >= usage.quotaBytes;
  return (
    <p class="storage-notice" role="status">
      {full
        ? `Storage is full (${formatStorageBytes(usage.quotaBytes)}). New mail is returned to senders until you delete messages or empty Trash.`
        : `Storage is ${Math.floor((usage.usedBytes / usage.quotaBytes) * 100)}% full: ${formatStorageBytes(usage.usedBytes)} of ${formatStorageBytes(usage.quotaBytes)}. Delete messages or empty Trash to keep receiving mail.`}
    </p>
  );
}
