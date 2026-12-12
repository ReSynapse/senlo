import {
  computed,
  createModel,
  effect,
  signal,
  untracked,
  type ReadonlySignal,
} from "@preact/signals-core";
import { ApiError, errorMessage, withDeadline, type ApiClient } from "../api/client.ts";
import * as c from "../contracts/mail.ts";
import { setMailSpam } from "../contracts/mail-spam.ts";
import { isCancelledError } from "@tanstack/query-core";
import { createQueryClient, FRESH_MS, type QueryClient, type QueryKey } from "../query/client.ts";
import { mailKeys } from "../query/keys.ts";
import type { z } from "zod";
import { isHeld, listedTime } from "../mail-later.ts";
import { mailSearchQuery, parseMailSearch } from "../mail-search.ts";

const SENDER_BLOCKED = "Moved to Spam. Later mail from this sender will go to Spam too.";
const MARKED_SPAM = "Message marked as spam and moved to Spam.";

/** The toast that offers Undo after one message moves to Trash; it names the message. */
export function trashedNotice(subject?: string): string {
  const name = (subject ?? "").trim();
  if (!name) return "Moved to Trash.";
  return `Moved “${name.length > 24 ? `${name.slice(0, 23).trimEnd()}…` : name}” to Trash.`;
}

export type MailSendReceipt = z.output<typeof c.sendDraft.response>;
type MailPage = z.output<typeof c.mailPage>;
type Mailboxes = z.output<typeof c.listMailboxes.response>;
type Categories = z.output<typeof c.listCategories.response>;
type EventPage = z.output<typeof c.eventPage>;
/** Account, workspace and role; cache keys and request fences follow it. */
type Scope = ReadonlySignal<string | null>;
type MailFilters = NonNullable<z.input<typeof c.listMail.query>>;

const SEARCH_DEBOUNCE_MS = 200;
/** A mail read that has not answered by then fails as a network error. */
const READ_DEADLINE_MS = 30_000;

/** Newest first, as the server orders lists: listed time (arrival, or the
 * wake time of a snooze that ended before ADR 0250), then id. */
const newer = (a: c.Mail, b: c.Mail) =>
  listedTime(a) === listedTime(b) ? a.id > b.id : listedTime(a) > listedTime(b);

/**
 * A fresh first page replaces the loaded rows it covers; rows loaded from
 * older pages stay, with their cursor. A last page replaces everything.
 */
export function mergeFirstPage(
  page: MailPage,
  loaded: readonly c.Mail[],
  loadedCursor: string | null,
): MailPage {
  const last = page.messages.at(-1);
  if (!page.nextCursor || !last) return page;
  const ids = new Set(page.messages.map((m) => m.id));
  const older = loaded.filter((m) => !ids.has(m.id) && newer(last, m));
  return older.length ? { messages: [...page.messages, ...older], nextCursor: loadedCursor } : page;
}

/** Replaces or inserts one row without re-sorting the list. */
function placed(rows: readonly c.Mail[], message: c.Mail): c.Mail[] {
  const at = rows.findIndex((m) => m.id === message.id);
  if (at >= 0 && listedTime(rows[at]!) === listedTime(message)) {
    const next = rows.slice();
    next[at] = message;
    return next;
  }
  const rest = at >= 0 ? rows.filter((_, index) => index !== at) : rows.slice();
  const to = rest.findIndex((m) => listedTime(m) <= listedTime(message));
  rest.splice(to < 0 ? rest.length : to, 0, message);
  return rest;
}

/** Whether a list with these filters could show the row (search is unknown, so yes). */
function mayList(filters: MailFilters, row: c.Mail) {
  if (filters.q || filters.from || filters.to || filters.subject || filters.hasAttachment)
    return true;
  if (filters.folder && row.folder !== filters.folder) return false;
  if (filters.starred && String(row.starred) !== filters.starred) return false;
  if (filters.unread && String(row.unread) !== filters.unread) return false;
  if (filters.categoryId && row.categoryId !== filters.categoryId) return false;
  if (filters.mailboxId && row.mailboxId !== filters.mailboxId) return false;
  return true;
}

/**
 * Reads go through `queries`, keyed by `context`: a revisited folder or a
 * remounted mailbox shows its cached rows at once and revalidates when stale.
 * Confirmed writes update the visible list's entry and mark the rest stale.
 * Without a shared client (tests, isolated screens) the model owns its cache.
 */
export const MailModel = createModel((api: ApiClient, context?: Scope, queries?: QueryClient) => {
  const cache = queries ?? createQueryClient({ gcTime: Infinity });
  const scope = () => context?.peek() ?? "local";
  // Confirmed writes; a cached read that overlapped one reads again.
  let writes = 0;
  function read<T>(
    queryKey: QueryKey,
    fetch: (request: { signal: AbortSignal; isCurrent: () => boolean }) => Promise<T>,
    staleTime = FRESH_MS,
  ): Promise<T> {
    const owner = scope();
    // A response for an earlier account or workspace never reaches the cache.
    const isCurrent = () => context === undefined || context.peek() === owner;
    return cache.fetchQuery({
      queryKey,
      staleTime,
      queryFn: async ({ signal }) => {
        // A read that overlapped a confirmed write reads again (bounded); a
        // caller joining this read in flight then still sees the write.
        // Each read has a deadline: callers joining a read that never settles
        // (sent as the device slept) would otherwise wait on it forever.
        const attempt = () =>
          withDeadline(signal, READ_DEADLINE_MS, (bounded) =>
            fetch({ signal: bounded, isCurrent }),
          );
        let seen = writes,
          result = await attempt();
        for (let retry = 0; seen !== writes && retry < 3; retry++) {
          seen = writes;
          result = await attempt();
        }
        return result;
      },
    });
  }
  const readList = (key: string, staleTime?: number) =>
    read<MailPage>(
      mailKeys.list(scope(), key),
      (request) =>
        api.call(c.listMail, {
          query: { ...(JSON.parse(key) as MailFilters), body: "preview" },
          ...request,
        }),
      staleTime,
    );
  const readMailboxes = (staleTime?: number) =>
    read<Mailboxes>(
      mailKeys.mailboxes(scope()),
      (request) => api.call(c.listMailboxes, request),
      staleTime,
    );
  const readCategories = (staleTime?: number) =>
    read<Categories>(
      mailKeys.categories(scope()),
      (request) => api.call(c.listCategories, request),
      staleTime,
    );
  const messages = signal<c.Mail[]>([]),
    categories = signal<c.Category[]>([]),
    mailboxes = signal<c.ListedMailbox[]>([]),
    events = signal<c.CalendarEvent[]>([]);
  const status = signal<"idle" | "loading" | "ready" | "error">("idle"),
    error = signal<string | null>(null),
    busy = signal(false),
    refreshing = signal(false),
    listing = signal(false),
    inboxUnread = signal<number | null>(null),
    storage = signal<z.output<typeof c.workspaceStorage.response> | null>(null),
    notice = signal("");
  const loadedContext = signal<string | null>(null);
  const readyContext = computed(() =>
    status.value === "ready" && context?.value && loadedContext.value === context.value
      ? context.value
      : null,
  );
  const draftConflict = signal(false);
  const creationReplayed = signal(false);
  const folder = signal("inbox"),
    query = signal(""),
    categoryId = signal(""),
    /** Narrows the current folder to starred messages. */
    starredOnly = signal(false),
    selectedId = signal<string | null>(null),
    view = signal<"mail" | "calendar" | "agents" | "categories" | "domains">("mail"),
    /** The messages the last Move to Trash took, while its Undo is still offered. */
    trashed = signal<readonly string[]>([]);
  /** The search box's free text without its operators, for highlighting matches. */
  const searchText = computed(() => parseMailSearch(query.value).text.trim());
  const classificationAvailable = signal(false),
    deliveryMode = signal("local"),
    sendingStopped = signal(false),
    nextCursor = signal<string | null>(null),
    linkedNextCursor = signal<string | null>(null);
  let inflight: AbortController | null = null;
  let sendContext = new AbortController();
  let spamContext = new AbortController();
  let generation = 0;
  let listGeneration = 0;
  let mutationGeneration = 0;
  let refreshRequest: AbortController | null = null;
  // Filters whose rows are in `messages`; a change to other filters refetches.
  let listedFilters = "";
  const focused = signal<c.Mail | null>(null);
  effect(() => () => suspend());
  if (!queries) effect(() => () => cache.clear());
  const selectedRow = computed(
    () =>
      messages.value.find((m) => m.id === selectedId.value) ||
      (focused.value?.id === selectedId.value ? focused.value : null),
  );
  /**
   * The open message, always with its whole body. A list row carries only a
   * preview of a long body; until the full message arrives this is null, so
   * the reader, reply and draft editor never see a cut body.
   */
  const selected = computed(() => {
    const row = selectedRow.value;
    return row?.preview ? null : row;
  });
  const opening = computed(() => Boolean(selectedRow.value?.preview));
  /** Folders plus the Scheduled view (ADR 0218). */
  const inView = (m: c.Mail, view: string) => {
    switch (view) {
      case "scheduled":
        return isHeld(m);
      case "drafts":
        return m.folder === "drafts" && !isHeld(m);
      default:
        return m.folder === view;
    }
  };
  const filtered = computed(() =>
    messages.value.filter(
      (m) =>
        inView(m, folder.value) &&
        (!starredOnly.value || m.starred) &&
        (!categoryId.value || m.categoryId === categoryId.value),
    ),
  );
  const filters = (): MailFilters => ({
    ...(folder.peek() === "scheduled"
      ? { scheduled: "true" as const }
      : { folder: folder.peek() as c.Mail["folder"] }),
    ...(starredOnly.peek() ? { starred: "true" as const } : {}),
    ...(categoryId.peek() ? { categoryId: categoryId.peek() } : {}),
    // Operators in the search box become filters; the rest is the phrase (`q`).
    ...(query.peek() ? mailSearchQuery(parseMailSearch(query.peek())) : {}),
  });
  /** Keeps the visible list's cache entry equal to the confirmed rows, at its age. */
  function remember() {
    if (!listedFilters || status.peek() !== "ready") return;
    const key = mailKeys.list(scope(), listedFilters);
    cache.setQueryData<MailPage>(
      key,
      { messages: messages.peek(), nextCursor: nextCursor.peek() },
      { updatedAt: cache.getQueryState(key)?.dataUpdatedAt },
    );
  }
  /**
   * After a confirmed write, the cached lists that held or could hold the changed
   * rows revalidate on next read. Without `changed` (Empty Trash, a removed
   * category) every mail entry does. The badge is adjusted locally and written back.
   */
  function wrote(changed?: readonly (c.Mail | null | undefined)[], storageChanged = true) {
    writes++;
    const key = scope();
    if (!changed) {
      void cache.invalidateQueries({ queryKey: mailKeys.all(key), refetchType: "none" });
      remember();
      return;
    }
    const rows = changed.filter((row): row is c.Mail => Boolean(row));
    const ids = new Set(rows.map((row) => row.id));
    for (const entry of cache
      .getQueryCache()
      .findAll({ queryKey: [...mailKeys.all(key), "list"] })) {
      const filters = entry.queryKey[3];
      if (typeof filters !== "string" || filters === listedFilters) continue;
      const held = (entry.state.data as MailPage | undefined)?.messages.some((m) => ids.has(m.id));
      if (held || rows.some((row) => mayList(JSON.parse(filters) as MailFilters, row)))
        void cache.invalidateQueries({
          queryKey: entry.queryKey,
          exact: true,
          refetchType: "none",
        });
    }
    const unread = inboxUnread.peek(),
      boxes = mailKeys.mailboxes(key);
    if (unread !== null && cache.getQueryData(boxes))
      cache.setQueryData<Mailboxes>(boxes, (old) => old && { ...old, inboxUnread: unread }, {
        updatedAt: cache.getQueryState(boxes)?.dataUpdatedAt,
      });
    if (storageChanged)
      void cache.invalidateQueries({ queryKey: mailKeys.storage(key), refetchType: "none" });
    remember();
  }
  // The search text of the last list the effect asked for; only typing is debounced.
  let requestedQuery = "";
  effect(() => {
    void folder.value;
    const typed = query.value !== requestedQuery;
    void categoryId.value;
    void starredOnly.value;
    if (status.value !== "ready") return;
    requestedQuery = query.peek();
    const key = JSON.stringify(filters());
    if (key === listedFilters) {
      listing.value = false;
      return;
    }
    let stopped = false;
    const apply = (page: MailPage, version: number) => {
      if (stopped || version !== listGeneration) return;
      messages.value = page.messages;
      nextCursor.value = page.nextCursor;
      listedFilters = key;
      listing.value = false;
    };
    const cached = cache.getQueryData<MailPage>(mailKeys.list(scope(), key));
    if (cached) {
      // Show the folder's last rows now; revalidate only when they are stale.
      const version = ++listGeneration,
        mutations = mutationGeneration;
      apply(cached, version);
      void readList(key)
        .then((page) => {
          if (mutations === mutationGeneration) apply(page, version);
        })
        .catch(() => {
          /* Keep the cached rows; Refresh reports a lasting failure. */
        });
      return () => {
        stopped = true;
      };
    }
    listing.value = true;
    nextCursor.value = null;
    const start = () => {
      if (stopped) return;
      const version = ++listGeneration;
      void readList(key)
        .then((page) => apply(page, version))
        .catch((e) => {
          if (!stopped && !isCancelledError(e)) {
            error.value = errorMessage(e);
            listing.value = false;
          }
        });
    };
    // A folder or category switch reads on the next task; search waits for a pause in typing.
    const timer = setTimeout(start, typed ? SEARCH_DEBOUNCE_MS : 0);
    return () => {
      clearTimeout(timer);
      stopped = true;
    };
  });
  let linkedGeneration = 0;
  async function loadLinkedEvents(more: boolean, staleTime: number) {
    const id = selectedId.peek(),
      workspace = generation,
      version = ++linkedGeneration;
    if (!id) {
      events.value = [];
      linkedNextCursor.value = null;
      return;
    }
    try {
      const cursor = more ? linkedNextCursor.peek() : null;
      const r = cursor
        ? await api.call(c.listEvents, { query: { sourceMailId: id, cursor } })
        : await read<EventPage>(
            mailKeys.linkedEvents(scope(), id),
            (request) => api.call(c.listEvents, { query: { sourceMailId: id }, ...request }),
            staleTime,
          );
      if (workspace !== generation || version !== linkedGeneration || id !== selectedId.peek())
        return;
      events.value = more ? [...events.peek(), ...r.events] : r.events;
      linkedNextCursor.value = r.nextCursor;
    } catch (caught) {
      if (workspace === generation && version === linkedGeneration)
        error.value = errorMessage(caught);
    }
  }
  /** Explicit reloads (a saved or removed event) always read the server. The change
   * may concern another conversation, so every cached conversation revalidates on open. */
  const reloadLinkedEvents = (more = false) => {
    if (!more)
      void cache.invalidateQueries({
        queryKey: mailKeys.allLinkedEvents(scope()),
        refetchType: "none",
      });
    return loadLinkedEvents(more, 0);
  };
  effect(() => {
    const source = selectedId.value;
    const ready = status.value === "ready";
    const cached =
      ready && source
        ? cache.getQueryData<EventPage>(mailKeys.linkedEvents(scope(), source))
        : undefined;
    events.value = cached?.events ?? [];
    linkedNextCursor.value = cached?.nextCursor ?? null;
    if (ready && source) void loadLinkedEvents(false, FRESH_MS);
  });
  // Mail ids whose full message is on its way (a body read or a mark-read reply).
  const bodyReads = new Set<string>();
  /** Swaps an opened preview row for the whole message. */
  async function readBody(id: string) {
    if (bodyReads.has(id)) return;
    bodyReads.add(id);
    const workspace = generation;
    try {
      const r = await api.call(c.getMail, { params: { id } });
      if (workspace !== generation) return;
      const row = messages.peek().find((m) => m.id === id);
      if (row?.preview) messages.value = placed(messages.peek(), r.message);
      else if (focused.peek()?.id === id && focused.peek()?.preview) focused.value = r.message;
    } catch (caught) {
      if (workspace !== generation || selectedId.peek() !== id) return;
      error.value =
        caught instanceof ApiError && caught.status === 404
          ? "This message is no longer available."
          : errorMessage(caught);
      selectedId.value = null;
    } finally {
      bodyReads.delete(id);
    }
  }
  effect(() => {
    const row = selectedRow.value;
    if (status.value === "ready" && row?.preview && !bodyReads.has(row.id))
      untracked(() => void readBody(row.id));
  });
  /** Best effort: a missing usage reading never blocks mail. */
  async function refreshStorage(staleTime = FRESH_MS) {
    const workspace = generation;
    try {
      const usage = await read(
        mailKeys.storage(scope()),
        (request) => api.call(c.workspaceStorage, request),
        staleTime,
      );
      if (workspace === generation) storage.value = usage;
    } catch {
      /* Keep the previous reading. */
    }
  }
  function applyMailboxes(boxes: Mailboxes) {
    mailboxes.value = boxes.mailboxes;
    inboxUnread.value = boxes.inboxUnread ?? null;
    classificationAvailable.value = boxes.classificationAvailable;
    deliveryMode.value = boxes.deliveryMode;
    sendingStopped.value = boxes.sendingStopped === true;
  }
  const isStale = (key: QueryKey) => {
    const state = cache.getQueryState(key);
    return !state || state.isInvalidated || Date.now() - state.dataUpdatedAt >= FRESH_MS;
  };
  /**
   * Reads the server and merges the first page into the loaded rows, so older
   * pages stay. `ifStale` (window focus, a remount) does nothing while the list
   * and counts are inside their fresh window and reuses fresh entries otherwise.
   */
  async function refreshMail(options: { ifStale?: boolean } = {}) {
    if (status.peek() !== "ready" || refreshRequest) return;
    if (
      options.ifStale &&
      !isStale(mailKeys.list(scope(), JSON.stringify(filters()))) &&
      !isStale(mailKeys.mailboxes(scope()))
    )
      return;
    const staleTime = options.ifStale ? FRESH_MS : 0;
    const controller = new AbortController();
    refreshRequest = controller;
    refreshing.value = true;
    // A manual refresh reads usage again too, so a full-storage notice appears or clears.
    void refreshStorage(staleTime);
    const workspace = generation,
      version = ++listGeneration,
      mutations = mutationGeneration,
      querySnapshot = JSON.stringify(filters()),
      id = selectedId.peek();
    const current = () =>
      !controller.signal.aborted &&
      workspace === generation &&
      version === listGeneration &&
      mutations === mutationGeneration &&
      querySnapshot === JSON.stringify(filters());
    try {
      const [page, boxes, opened] = await Promise.all([
        readList(querySnapshot, staleTime),
        readMailboxes(staleTime),
        id
          ? withDeadline(controller.signal, READ_DEADLINE_MS, (signal) =>
              api.call(c.getMail, { params: { id }, signal }),
            ).catch((caught) => {
              if (caught instanceof ApiError && caught.status === 404) return null;
              throw caught;
            })
          : Promise.resolve(null),
      ]);
      if (!current()) return;
      const stillSelected = id && id === selectedId.peek();
      if (id !== selectedId.peek()) focused.value = selected.peek();
      const merged = mergeFirstPage(page, messages.peek(), nextCursor.peek());
      messages.value = stillSelected
        ? merged.messages.flatMap((message) =>
            message.id === id ? (opened ? [opened.message] : []) : [message],
          )
        : merged.messages;
      nextCursor.value = merged.nextCursor;
      applyMailboxes(boxes);
      listedFilters = querySnapshot;
      listing.value = false;
      if (stillSelected) {
        focused.value = opened?.message ?? null;
        if (!opened) selectedId.value = null;
      }
    } catch (caught) {
      if (current()) error.value = errorMessage(caught);
    } finally {
      controller.abort();
      if (refreshRequest === controller) {
        refreshRequest = null;
        refreshing.value = false;
      }
    }
  }
  /** Shows cached rows at once and revalidates; `fresh` always reads the server. */
  async function load(options: { fresh?: boolean } = {}) {
    const loadContext = context?.peek();
    if (context !== undefined && !loadContext) return;
    refreshRequest?.abort();
    refreshRequest = null;
    refreshing.value = false;
    spamContext.abort();
    spamContext = new AbortController();
    sendContext.abort();
    sendContext = new AbortController();
    generation++;
    busy.value = false;
    listing.value = false;
    listedFilters = "";
    inboxUnread.value = null;
    storage.value = null;
    focused.value = null;
    nextCursor.value = null;
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;
    status.value = "loading";
    loadedContext.value = null;
    const live = () =>
      !controller.signal.aborted && (context === undefined || context.peek() === loadContext);
    error.value = null;
    messages.value = [];
    categories.value = [];
    events.value = [];
    linkedNextCursor.value = null;
    linkedGeneration++;
    mailboxes.value = [];
    selectedId.value = null;
    const listKey = JSON.stringify(filters()),
      key = scope();
    const ready = (boxes: Mailboxes, page: MailPage, cats: Categories) => {
      applyMailboxes(boxes);
      messages.value = page.messages;
      categories.value = cats.categories;
      listedFilters = listKey;
      nextCursor.value = page.nextCursor;
      loadedContext.value = loadContext ?? null;
      status.value = "ready";
    };
    const cachedBoxes = cache.getQueryData<Mailboxes>(mailKeys.mailboxes(key)),
      cachedPage = cache.getQueryData<MailPage>(mailKeys.list(key, listKey)),
      cachedCategories = cache.getQueryData<Categories>(mailKeys.categories(key));
    if (!options.fresh && cachedBoxes && cachedPage && cachedCategories) {
      ready(cachedBoxes, cachedPage, cachedCategories);
      const workspace = generation;
      void refreshMail({ ifStale: true });
      void readCategories()
        .then((r) => {
          if (workspace === generation) categories.value = r.categories;
        })
        .catch(() => {
          /* Keep the cached categories. */
        });
      return;
    }
    const staleTime = options.fresh ? 0 : FRESH_MS;
    try {
      // These reads only need the workspace, so they start together.
      void refreshStorage();
      const [boxes, page, firstCategories] = await Promise.all([
        readMailboxes(staleTime),
        readList(listKey, staleTime),
        readCategories(staleTime),
      ]);
      if (!live()) return;
      // A workspace's first mailbox read creates its default categories; an
      // empty answer may have raced that, so it is read once more.
      const cats = firstCategories.categories.length ? firstCategories : await readCategories(0);
      if (!live()) return;
      ready(boxes, page, cats);
    } catch (caught) {
      if (live()) {
        error.value = errorMessage(caught);
        status.value = "error";
      }
    }
  }
  async function run(
    task: (current: () => boolean) => Promise<void>,
    authorized: () => boolean = () => true,
  ) {
    const version = generation;
    const current = () => version === generation && authorized();
    if (busy.value || !current()) return false;
    mutationGeneration++;
    busy.value = true;
    error.value = null;
    notice.value = "";
    try {
      await task(current);
      return current();
    } catch (caught) {
      if (current()) error.value = errorMessage(caught);
      return false;
    } finally {
      if (version === generation) {
        mutationGeneration++;
        busy.value = false;
      }
    }
  }
  /** Empty trash or Empty spam: bounded pages until nothing more can go. */
  function emptyFolder(folder: "trash" | "spam", workspaceId: string, authorized?: () => boolean) {
    const label = folder === "trash" ? "Trash" : "Spam";
    return run(async (current) => {
      let deleted = 0,
        kept = 0;
      // Each request is bounded; stop when nothing more can be removed.
      try {
        for (let page = 0; page < 40; page++) {
          const r = await api.call(folder === "trash" ? c.emptyTrash : c.emptySpam, {
            body: { workspaceId },
            isCurrent: current,
          });
          if (!current()) return;
          deleted += r.deleted;
          kept = r.kept;
          if (!r.more) break;
          if (r.deleted === 0) notice.value = "Removing draft history…";
          if (page === 39)
            throw new ApiError(
              409,
              "cleanup_pending",
              `More cleanup remains. Review ${label} and continue emptying it.`,
            );
        }
      } catch (caught) {
        if (current()) {
          if (deleted) await refreshMail();
          if (current())
            notice.value = deleted
              ? `${deleted} ${deleted === 1 ? "message" : "messages"} deleted forever before the error.`
              : `Cleanup did not finish. Review ${label} before continuing.`;
        }
        throw caught;
      }
      wrote();
      const selected = selectedId.peek();
      if (selected && messages.peek().find((m) => m.id === selected)?.folder === folder) {
        selectedId.value = null;
        focused.value = null;
      }
      await refreshMail();
      if (!current()) return;
      notice.value =
        `${deleted} ${deleted === 1 ? "message" : "messages"} deleted forever.` +
        (kept
          ? ` ${kept} kept until sending, forwarding or a reply draft no longer needs ${kept === 1 ? "it" : "them"}.`
          : "");
    }, authorized);
  }
  const unreadInInbox = (m: c.Mail | null | undefined) =>
    m?.folder === "inbox" && m.unread ? 1 : 0;
  function replace(message: c.Mail, storageChanged = true) {
    mutationGeneration++;
    const previous =
      messages.peek().find((m) => m.id === message.id) ??
      (focused.peek()?.id === message.id ? focused.peek() : null);
    const unread = inboxUnread.peek();
    if (previous && unread !== null)
      inboxUnread.value = Math.max(0, unread + unreadInInbox(message) - unreadInInbox(previous));
    if (focused.peek()?.id === message.id) focused.value = message;
    messages.value = placed(messages.peek(), message);
    wrote([previous, message], storageChanged);
  }
  function rememberCategories() {
    cache.setQueryData<Categories>(mailKeys.categories(scope()), {
      categories: categories.peek(),
    });
  }
  async function patch(
    id: string,
    body: {
      unread?: boolean;
      starred?: boolean;
      folder?: "inbox" | "trash";
      categoryId?: string | null;
    },
  ) {
    return run(async (current) => {
      const r = await api.call(c.updateMail, { params: { id }, body });
      if (!current()) return;
      replace(r.message, false);
      if (body.folder && selectedId.peek() === id && body.folder !== folder.peek()) {
        selectedId.value = null;
        focused.value = null;
      }
      if (body.folder === "trash") {
        trashed.value = [id];
        notice.value = trashedNotice(r.message.subject);
      }
    });
  }
  // Marking read bypasses `run` so an in-flight action cannot drop it.
  // Its reply is the whole message, so an opened preview row waits for it.
  async function markRead(id: string) {
    mutationGeneration++;
    const version = generation,
      claimed = !bodyReads.has(id);
    if (claimed) bodyReads.add(id);
    try {
      const r = await api.call(c.updateMail, { params: { id }, body: { unread: false } });
      if (version === generation) replace(r.message, false);
    } catch (caught) {
      if (version === generation) error.value = errorMessage(caught);
    } finally {
      if (claimed) bodyReads.delete(id);
      if (version === generation && selectedRow.peek()?.id === id && selectedRow.peek()?.preview)
        void readBody(id);
    }
  }
  function open(message: c.Mail) {
    // Mark-read first: its reply carries the whole body, so no second read runs.
    if (message.unread) void markRead(message.id);
    selectedId.value = message.id;
  }
  async function saveDraft(
    body: {
      mailboxId: string;
      to: string;
      cc?: string;
      bcc?: string;
      subject: string;
      text: string;
      replyToId?: string | null;
    },
    id?: string,
    expected?: c.DraftSnapshot,
    creationRequestId?: string,
    announce = true,
  ): Promise<c.Mail | null> {
    let saved: c.Mail | null = null;
    const ok = await run(async (current) => {
      draftConflict.value = false;
      creationReplayed.value = false;
      if (id && !expected) {
        draftConflict.value = true;
        throw new ApiError(
          409,
          "conflict",
          "Review the saved version before saving this recovered draft. Your edits are kept.",
        );
      }
      if (!id && !creationRequestId)
        throw new ApiError(
          409,
          "conflict",
          "Draft save recovery is unavailable. Your text is kept.",
        );
      const r = await (
        id
          ? api.call(c.editDraft, {
              params: { id },
              body: { ...body, expected: expected! },
              isCurrent: current,
            })
          : api.call(c.putDraftCreation, {
              params: { requestId: creationRequestId! },
              body,
              isCurrent: current,
            })
      ).catch((caught: unknown) => {
        if (id && current() && caught instanceof ApiError && caught.status === 409)
          draftConflict.value = true;
        throw caught;
      });
      if (!current()) return;
      creationReplayed.value = "replayed" in r && r.replayed === true;
      replace(r.message);
      saved = r.message;
      if (announce) notice.value = "Draft saved.";
    });
    return ok ? saved : null;
  }
  function suspend() {
    generation++;
    linkedGeneration++;
    // Stops mailbox reads still in flight; finished entries stay cached.
    void cache.cancelQueries({ queryKey: ["mail"] });
    inflight?.abort();
    refreshRequest?.abort();
    refreshRequest = null;
    refreshing.value = false;
    sendContext.abort();
    spamContext.abort();
    status.value = "idle";
    busy.value = false;
    listing.value = false;
  }
  function reset() {
    suspend();
    messages.value = [];
    categories.value = [];
    mailboxes.value = [];
    inboxUnread.value = null;
    storage.value = null;
    events.value = [];
    focused.value = null;
    selectedId.value = null;
    nextCursor.value = null;
    linkedNextCursor.value = null;
    query.value = "";
    categoryId.value = "";
    starredOnly.value = false;
    folder.value = "inbox";
    error.value = null;
    notice.value = "";
    draftConflict.value = false;
    creationReplayed.value = false;
    loadedContext.value = null;
  }
  if (context !== undefined)
    effect(() => {
      void context.value;
      reset();
    });
  async function setSpam(message: c.Mail, verdict: "spam" | "not_spam") {
    if (status.peek() !== "ready" || spamContext.signal.aborted || busy.peek()) return false;
    if (
      message.originFolder !== "inbox" ||
      message.deliveryState !== "idle" ||
      message.folder === "sent" ||
      message.folder === "drafts"
    ) {
      error.value = "Only resolved incoming messages can be marked as spam or not spam.";
      return false;
    }
    if (!Number.isSafeInteger(message.spamRevision) || message.spamRevision < 0) {
      error.value =
        "Reopen this message to read its current spam classification before changing it.";
      return false;
    }
    const signal = spamContext.signal;
    return run(async (current) => {
      notice.value = "";
      const accept = (latest: c.Mail) => {
        if (latest.id !== message.id)
          throw new Error("The spam receipt does not match this message.");
        // A list/read started before this receipt must not restore its old verdict.
        listGeneration++;
        if (selectedId.peek() === latest.id) focused.value = latest;
        replace(latest, false);
      };
      try {
        const result = await api.call(setMailSpam, {
          params: { id: message.id },
          body: { verdict, revision: message.spamRevision },
          signal,
        });
        if (!current() || signal.aborted) return;
        accept(result.message);
        notice.value =
          verdict === "spam"
            ? result.senderRule === "block"
              ? SENDER_BLOCKED
              : MARKED_SPAM
            : result.senderRule === "allow"
              ? "Moved to Inbox. Later mail from this sender will stay in Inbox."
              : "Message marked as not spam and moved to Inbox.";
      } catch (caught) {
        if (!current() || signal.aborted) throw caught;
        if (
          caught instanceof ApiError &&
          (caught.status === 409 || caught.status === 0 || caught.status >= 500)
        ) {
          try {
            const latest = await api.call(c.getMail, { params: { id: message.id }, signal });
            if (!current() || signal.aborted) throw caught;
            accept(latest.message);
            notice.value =
              "Current spam classification refreshed. Review it before choosing again.";
          } catch {
            if (current() && !signal.aborted)
              notice.value =
                "The spam change was not confirmed. Reopen the message to review its current classification before choosing again.";
          }
        }
        throw caught;
      }
    });
  }

  return {
    messages,
    readyContext,
    categories,
    mailboxes,
    events,
    status,
    error,
    busy,
    refreshing,
    listing,
    inboxUnread,
    storage,
    notice,
    draftConflict,
    creationReplayed,
    folder,
    query,
    searchText,
    categoryId,
    starredOnly,
    selectedId,
    trashed,
    selected,
    opening,
    filtered,
    view,
    classificationAvailable,
    deliveryMode,
    sendingStopped,
    nextCursor,
    load,
    refreshMail,
    suspend,
    reset,
    open,
    /** A signature saved in settings reaches the next message at once (ADR 0231). */
    setMailboxSignature(id: string, signature: string, signatureLogoUrl?: string | null) {
      const patch = (boxes: readonly c.ListedMailbox[]) =>
        boxes.map((box) =>
          box.id === id
            ? { ...box, signature, ...(signatureLogoUrl !== undefined ? { signatureLogoUrl } : {}) }
            : box,
        );
      mailboxes.value = patch(mailboxes.peek());
      const key = mailKeys.mailboxes(scope());
      if (cache.getQueryData(key))
        cache.setQueryData<Mailboxes>(
          key,
          (old) => old && { ...old, mailboxes: patch(old.mailboxes) },
          { updatedAt: cache.getQueryState(key)?.dataUpdatedAt },
        );
    },
    async checkDraftCreation(
      requestId: string,
    ): Promise<
      { found: false } | { found: true; result: z.output<typeof c.draftCreationResult> } | null
    > {
      let result:
        | { found: false }
        | { found: true; result: z.output<typeof c.draftCreationResult> }
        | null = null;
      const ok = await run(async (current) => {
        try {
          const saved = await api.call(c.getDraftCreation, {
            params: { requestId },
            isCurrent: current,
          });
          if (current()) result = { found: true, result: saved };
        } catch (caught) {
          if (caught instanceof ApiError && caught.status === 404) {
            if (current()) result = { found: false };
          } else throw caught;
        }
      });
      return ok ? result : null;
    },
    async cancelDraftCreation(
      requestId: string,
    ): Promise<z.output<typeof c.draftCreationResult> | null> {
      let result: z.output<typeof c.draftCreationResult> | null = null;
      const ok = await run(async (current) => {
        const saved = await api.call(c.cancelDraftCreation, {
          params: { requestId },
          isCurrent: current,
        });
        if (current()) result = saved;
      });
      return ok ? result : null;
    },
    async readDraft(id: string): Promise<c.Mail | null> {
      let message: c.Mail | null = null;
      const ok = await run(async (current) => {
        const result = await api.call(c.getMail, { params: { id } });
        if (!current()) return;
        replace(result.message, false);
        message = result.message;
      });
      return ok ? message : null;
    },
    markRead,
    openById(id: string) {
      return run(async (current) => {
        const response = await api.call(c.getMail, { params: { id } });
        if (!current()) return;
        let message = response.message;
        if (message.unread) {
          message = (await api.call(c.updateMail, { params: { id }, body: { unread: false } }))
            .message;
          if (!current()) return;
          // Record the unread copy first so the inbox count sees the change.
          replace(response.message, false);
        }
        focused.value = message;
        folder.value = message.folder;
        query.value = "";
        categoryId.value = "";
        starredOnly.value = false;
        replace(message, false);
        selectedId.value = id;
        view.value = "mail";
      });
    },
    patch,
    /**
     * One change for many messages. Skipped messages (spam, sending, gone)
     * stay as they are and are counted in the notice.
     */
    async bulkPatch(ids: readonly string[], body: Parameters<typeof patch>[1]) {
      let changed = 0;
      const ok = await run(async (current) => {
        const skipped: { id: string; reason: string }[] = [];
        for (let at = 0; at < ids.length; at += c.BULK_MAIL_LIMIT) {
          const r = await api.call(c.bulkUpdateMail, {
            body: { ids: ids.slice(at, at + c.BULK_MAIL_LIMIT), patch: body },
          });
          if (!current()) return;
          for (const state of r.messages) {
            const held =
              messages.peek().find((m) => m.id === state.id) ??
              (focused.peek()?.id === state.id ? focused.peek() : null);
            if (held) replace({ ...held, ...state }, false);
          }
          changed += r.messages.length;
          skipped.push(...r.skipped);
        }
        const open = selectedId.peek();
        if (body.folder && open && ids.includes(open) && body.folder !== folder.peek()) {
          selectedId.value = null;
          focused.value = null;
        }
        if (skipped.length)
          notice.value = `Skipped ${skipped.length} ${skipped.length === 1 ? "message" : "messages"}. ${skipped[0]!.reason}`;
        else if (body.folder === "trash" && changed) {
          const moved = ids.filter((id) => !skipped.some((s) => s.id === id));
          trashed.value = moved;
          notice.value =
            moved.length === 1
              ? trashedNotice(messages.peek().find((m) => m.id === moved[0])?.subject)
              : `Moved ${moved.length} messages to Trash.`;
        }
      });
      return ok ? changed : null;
    },
    /** Holds a saved draft until `sendAt`; undo send holds it a few seconds. */
    async schedule(
      id: string,
      body: { intentId: string; revision: number; sendAt: number },
    ): Promise<c.Mail | null> {
      let held: c.Mail | null = null;
      const ok = await run(async (current) => {
        const r = await api.call(c.scheduleDraft, { params: { id }, body });
        if (!current()) return;
        replace(r.message);
        held = r.message;
      });
      return ok ? held : null;
    },
    /** Returns a held send to Drafts. */
    async cancelScheduled(id: string): Promise<c.Mail | null> {
      let draft: c.Mail | null = null;
      const ok = await run(async (current) => {
        try {
          const r = await api.call(c.cancelScheduledSend, { params: { id }, body: undefined });
          if (!current()) return;
          replace(r.message);
          draft = r.message;
        } catch (caught) {
          // Too late: show where the message is now.
          if (current() && caught instanceof ApiError && caught.status === 409) {
            const latest = await api.call(c.getMail, { params: { id } }).catch(() => null);
            if (latest && current()) replace(latest.message);
          }
          throw caught;
        }
      });
      return ok ? draft : null;
    },
    sendScheduledNow(id: string) {
      return run(async (current) => {
        const r = await api.call(c.sendScheduledNow, { params: { id }, body: undefined });
        if (!current()) return;
        replace(r.message);
        if (selectedId.peek() === id && folder.peek() === "scheduled") {
          selectedId.value = null;
          focused.value = null;
        }
        notice.value = r.message.folder === "sent" ? "Sent." : "";
      });
    },
    /** Reads one message again, e.g. after an undo window closes. */
    async refreshMessage(id: string) {
      try {
        const r = await api.call(c.getMail, { params: { id } });
        replace(r.message);
        return r.message;
      } catch {
        return null;
      }
    },
    /**
     * Marks the message as spam, which also blocks a verified sender: their later
     * mail goes to Spam. Unverified senders are never remembered (ADR 0165).
     */
    async blockSender(message: c.Mail) {
      if (!(await setSpam(message, "spam"))) return false;
      if (notice.peek() === SENDER_BLOCKED || notice.peek() === MARKED_SPAM)
        notice.value =
          notice.peek() === SENDER_BLOCKED
            ? "Sender blocked. This message moved to Spam."
            : "Moved to Spam. This sender isn't verified, so later mail from them is checked as usual.";
      return true;
    },
    setSpam,
    /** Puts the last trashed messages back where they came from. */
    undoTrash() {
      const ids = trashed.peek();
      trashed.value = [];
      if (!ids.length) return Promise.resolve(false);
      return run(async (current) => {
        for (const id of ids) {
          const r = await api.call(c.restoreMail, { params: { id }, body: undefined });
          if (!current()) return;
          replace(r.message, false);
        }
        notice.value = ids.length === 1 ? "Message restored." : `${ids.length} messages restored.`;
      });
    },
    restore(id: string) {
      return run(async (current) => {
        const r = await api.call(c.restoreMail, { params: { id }, body: undefined });
        if (!current()) return;
        replace(r.message, false);
        if (selectedId.peek() === id) {
          selectedId.value = null;
          focused.value = null;
        }
        notice.value = `Message restored to ${r.message.folder === "spam" ? "Spam" : r.message.folder === "inbox" ? "Inbox" : r.message.folder === "drafts" ? "Drafts" : "Sent"}.`;
      });
    },
    /** Trash only; the server refuses unsettled delivery or forwarding. */
    deleteForever(id: string, authorized?: () => boolean) {
      return run(async (current) => {
        try {
          for (let page = 0; page < 40; page++) {
            const result = await api.call(c.deleteMailForever, {
              params: { id },
              isCurrent: current,
            });
            if (!current()) return;
            if (result.deleted) {
              const removed = messages.peek().find((m) => m.id === id) ?? null;
              messages.value = messages.peek().filter((m) => m.id !== id);
              wrote([removed, focused.peek()?.id === id ? focused.peek() : null]);
              if (selectedId.peek() === id) {
                selectedId.value = null;
                focused.value = null;
              }
              notice.value = "Message deleted forever.";
              return;
            }
            if (!result.more)
              throw new ApiError(
                409,
                "cleanup_pending",
                "Deletion was not confirmed. Review Trash before continuing.",
              );
            notice.value = "Removing draft history…";
          }
          throw new ApiError(
            409,
            "cleanup_pending",
            "More draft history remains. Review Trash and continue deleting.",
          );
        } catch (caught) {
          if (current()) notice.value = "Deletion did not finish. Review Trash before continuing.";
          throw caught;
        }
      }, authorized);
    },
    emptyTrash(workspaceId: string, authorized?: () => boolean) {
      return emptyFolder("trash", workspaceId, authorized);
    },
    emptySpam(workspaceId: string, authorized?: () => boolean) {
      return emptyFolder("spam", workspaceId, authorized);
    },
    /** RFC 8058 one-click unsubscribe; the server sends the request. */
    unsubscribe(id: string) {
      return run(async (current) => {
        await api.call(c.unsubscribeMail, { params: { id }, body: undefined, isCurrent: current });
        if (current()) notice.value = "Unsubscribed.";
      });
    },
    saveDraft,
    acceptMessage: replace,
    classify(id: string, model: "clef" | "clef-flash") {
      return run(async (current) => {
        const r = await api.call(c.classifyMail, { params: { id }, body: { model } });
        if (!current()) return;
        replace(r.message, false);
      });
    },
    async send(
      id: string,
      body: { intentId: string; revision: number },
      signal?: AbortSignal,
    ): Promise<MailSendReceipt | null> {
      if (status.peek() !== "ready" || signal?.aborted || sendContext.signal.aborted) return null;
      const controller = new AbortController(),
        contextSignal = sendContext.signal,
        abort = () => controller.abort();
      contextSignal.addEventListener("abort", abort, { once: true });
      signal?.addEventListener("abort", abort, { once: true });
      let receipt: MailSendReceipt | null = null;
      try {
        const ok = await run(async (current) => {
          notice.value = "";
          let result;
          try {
            result = await api.call(c.sendDraft, {
              params: { id },
              body,
              signal: controller.signal,
            });
          } catch (caught) {
            // Refresh the current lock without treating this as an intent
            // receipt. Only the send journal can reconcile a pending intent.
            if (current() && !controller.signal.aborted) {
              try {
                const latest = await api.call(c.getMail, {
                  params: { id },
                  signal: controller.signal,
                });
                if (current() && !controller.signal.aborted) replace(latest.message, false);
              } catch {
                /* Preserve the original send error and the pending intent. */
              }
            }
            throw caught;
          }
          if (!current() || controller.signal.aborted) return;
          replace(result.message);
          receipt = result;
          if (result.attempt.state === "accepted")
            notice.value =
              deliveryMode.peek() === "local"
                ? "Message captured in the local outbox."
                : "Message accepted by the provider.";
        });
        return ok && !controller.signal.aborted ? receipt : null;
      } finally {
        contextSignal.removeEventListener("abort", abort);
        signal?.removeEventListener("abort", abort);
      }
    },
    demo() {
      return run(async (current) => {
        await api.call(c.loadDemo, { body: undefined });
        if (current()) await load({ fresh: true });
      });
    },
    addCategory(body: {
      name: string;
      description: string;
      color: c.Category["color"];
      view?: c.CategoryView;
    }) {
      return run(async (current) => {
        const r = await api.call(c.createCategory, { body });
        if (!current()) return;
        categories.value = [...categories.peek(), r.category];
        rememberCategories();
      });
    },
    editCategory(
      id: string,
      body: {
        name: string;
        description: string;
        color: c.Category["color"];
        view?: c.CategoryView;
      },
      updated = "Category updated.",
    ) {
      return run(async (current) => {
        const r = await api.call(c.updateCategory, { params: { id }, body });
        if (!current()) return;
        categories.value = categories.peek().map((cat) => (cat.id === id ? r.category : cat));
        rememberCategories();
        notice.value = updated;
      });
    },
    async reloadCategories() {
      const version = generation;
      try {
        const r = await readCategories(0);
        if (version === generation) {
          categories.value = r.categories;
          if (categoryId.peek() && !r.categories.some((cat) => cat.id === categoryId.peek()))
            categoryId.value = "";
        }
      } catch (caught) {
        if (version === generation) error.value = errorMessage(caught);
      }
    },
    removeCategory(id: string) {
      return run(async (current) => {
        await api.call(c.deleteCategory, { params: { id } });
        if (!current()) return;
        categories.value = categories.peek().filter((cat) => cat.id !== id);
        const clear = (m: c.Mail) =>
          m.categoryId === id
            ? { ...m, categoryId: null, confidence: null, classificationModel: null }
            : m;
        messages.value = messages.peek().map(clear);
        rememberCategories();
        wrote();
        if (focused.peek()) focused.value = clear(focused.peek()!);
        notice.value = "Category removed. Your messages are kept.";
        categoryId.value = "";
      });
    },
    reloadLinkedEvents,
    linkedNextCursor,
    moreLinkedEvents() {
      return reloadLinkedEvents(true);
    },
    more() {
      return run(async (current) => {
        const activeFilters = JSON.stringify(filters());
        const cursor = nextCursor.peek();
        if (!cursor) return;
        const r = await api.call(c.listMail, {
          query: { ...filters(), cursor, body: "preview" },
        });
        if (!current() || JSON.stringify(filters()) !== activeFilters) return;
        messages.value = [...messages.peek(), ...r.messages];
        nextCursor.value = r.nextCursor;
      });
    },
  };
});
export type MailModel = InstanceType<typeof MailModel>;
