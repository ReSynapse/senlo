import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { ChevronDown, Inbox, ListChecks, PenLine, Search, X } from "lucide-react-native";
import { useCallback, useRef } from "react";
import { BackHandler, FlatList, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { CategorySuggestion, Mail } from "../../../../src/core/contracts/mail.ts";
import { MailErasureReviewModel } from "../../../../src/core/models/mail-erasure-review.ts";
import type { MobileMailboxModel } from "../../../../src/core/models/mobile-mailbox.ts";
import {
  ConfirmDialog,
  IconButton,
  LoadingLine,
  Pill,
  RefreshPill,
  RowsSkeleton,
  Toast,
} from "../calm";
import { ErrorMessage } from "../components";
import { organizations } from "../services";
import { AutomationsSheet } from "../settings/Filters";
import { useTheme } from "../styles";
import { Reader } from "./Reader";
import { PublicMailbox } from "../settings/workspace/PublicMailbox";
import { BulkBar } from "./list/BulkBar";
import {
  AutomationPill,
  AutomationSheet,
  FilterRow,
  FolderSheet,
  SuggestionSheet,
} from "./list/Filters";
import { CONFIRMATION, emptyCopy, listTitle, searchScope } from "./list/format";
import { useDeliveryContext, useMailLive } from "./list/live";
import { MessageRow } from "./list/MessageRow";
import { ListNotices } from "./list/Notices";

/** The mail section: the open message, or the conversation list. */
export function MailSection({ model }: { model: MobileMailboxModel }) {
  useSignals();
  useMailLive(model);
  const { ui } = useTheme();
  const { mail } = model;
  if (mail.selected.value) return <Reader model={model} message={mail.selected.value} />;
  // A list row carries only a preview; the reader waits for the whole message.
  if (mail.opening.value)
    return (
      <View style={ui.empty}>
        <LoadingLine label="Opening the conversation…" />
        <ErrorMessage message={mail.error.value} />
        <Pill label="Back to the list" onPress={() => (mail.selectedId.value = null)} />
      </View>
    );
  // Like web: a workspace without an address sets one up before its list shows.
  if (mail.status.value === "ready" && !mail.mailboxes.value.length)
    return (
      <ScrollView contentContainerStyle={ui.content}>
        <PublicMailbox reloadMail={() => mail.load()} />
      </ScrollView>
    );
  return <MessageList model={model} />;
}

/**
 * Web's message list on a phone: a folder heading that opens the folders, search,
 * Starred and category filters, conversation rows, pull to refresh and
 * long-press selection with the folder's bulk actions.
 */
function MessageList({ model }: { model: MobileMailboxModel }) {
  useSignals();
  const { ui, colors } = useTheme();
  const { mail, conversations, categorySuggestions } = model;
  const search = useRef<TextInput>(null);
  const folderOpen = useSignal(false),
    suggestion = useSignal<CategorySuggestion | null>(null),
    automationOpen = useSignal(false),
    forwardingOpen = useSignal(false);
  // Checked rows, by the id of the row's message. A new view starts empty.
  const checked = useSignal<ReadonlySet<string>>(new Set()),
    selectMode = useSignal(false);
  useSignalEffect(() => {
    void [mail.folder.value, mail.categoryId.value, mail.starredOnly.value, mail.query.value];
    void mail.readyContext.value;
    checked.value = new Set();
    selectMode.value = false;
  });
  // Rows that left the list (moved, trashed) drop out of the selection.
  const shownChecked = useComputed(() => {
    const ids = checked.value,
      rows = conversations.summaries.value;
    return ids.size ? rows.filter((row) => ids.has(row.id)) : ([] as Mail[]);
  });
  const selecting = useComputed(() => selectMode.value || shownChecked.value.length > 0);
  const unreadThreads = useComputed(() => {
    const ids = new Set<string>();
    for (const m of mail.messages.value) {
      const thread = conversations.descriptions.value.get(m.id);
      if (m.unread && thread?.linked && m.folder !== "drafts") ids.add(thread.id);
    }
    return ids;
  });
  function clear() {
    checked.value = new Set();
    selectMode.value = false;
  }
  function toggle(id: string, start = false) {
    const rows = conversations.summaries.peek(),
      next = new Set(rows.filter((r) => checked.peek().has(r.id)).map((r) => r.id));
    if (next.has(id)) next.delete(id);
    else next.add(id);
    checked.value = next;
    if (start) selectMode.value = true;
  }
  // Android Back leaves selection before it leaves the list.
  useSignalEffect(() => {
    if (!selecting.value) return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      clear();
      return true;
    });
    return () => back.remove();
  });
  function openConversation(message: Mail) {
    mail.open(message);
    // Opening a conversation marks its loaded unread members read.
    const thread = conversations.descriptions.peek().get(message.id);
    if (thread?.linked)
      for (const member of mail.messages.peek())
        if (
          member.id !== message.id &&
          member.unread &&
          member.folder !== "drafts" &&
          conversations.descriptions.peek().get(member.id)?.id === thread.id
        )
          void mail.markRead(member.id);
  }
  function clearSearch() {
    mail.query.value = "";
    search.current?.focus();
  }
  function refresh() {
    mail.error.value = null;
    void (mail.status.peek() === "ready" ? mail.refreshMail() : mail.load());
  }
  const context = useDeliveryContext();
  const erasure = useModel(() => new MailErasureReviewModel(mail, context, organizations.activeId));
  const dismissNotice = useCallback(() => (mail.notice.value = ""), [mail]);
  const dismissSuggestion = useCallback(
    () => (categorySuggestions.notice.value = ""),
    [categorySuggestions],
  );

  const status = mail.status.value,
    folder = mail.folder.value,
    query = mail.query.value,
    rows = conversations.summaries.value,
    shown = mail.filtered.value.length,
    listing = mail.listing.value,
    selectable = folder !== "drafts",
    canErase = organizations.canManage.value,
    category = mail.categories.value.find((c) => c.id === mail.categoryId.value),
    unread = mail.inboxUnread.value,
    title = listTitle(mail);
  const notice = mail.notice.value;
  const toast =
    notice && CONFIRMATION.test(notice)
      ? { message: notice, dismiss: dismissNotice }
      : categorySuggestions.notice.value
        ? { message: categorySuggestions.notice.value, dismiss: dismissSuggestion }
        : null;
  const [emptyTitle, emptyDescription] = emptyCopy(mail);

  return (
    <View style={ui.screen}>
      <View style={{ paddingHorizontal: 20, paddingTop: 14, paddingBottom: 10, gap: 10 }}>
        {selecting.value ? (
          <BulkBar
            model={model}
            rows={shownChecked}
            selectAll={() => (checked.value = new Set(rows.map((r) => r.id)))}
            clear={clear}
          />
        ) : (
          <>
            <View style={ui.row}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${title}. Choose a folder${unread ? `. ${unread} unread in Inbox` : ""}`}
                onPress={() => (folderOpen.value = true)}
                hitSlop={6}
                style={[ui.row, ui.grow, { gap: 6, minHeight: 44 }]}
              >
                <Text style={[ui.title, { flexShrink: 1 }]} numberOfLines={1}>
                  {title}
                </Text>
                <ChevronDown size={20} color={colors.muted} strokeWidth={1.8} />
                {unread ? (
                  <View
                    style={{
                      minWidth: 22,
                      paddingHorizontal: 7,
                      paddingVertical: 2,
                      borderRadius: 999,
                      backgroundColor: colors.selection,
                    }}
                  >
                    <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "700" }}>
                      {unread}
                    </Text>
                  </View>
                ) : null}
              </Pressable>
              {selectable && rows.length ? (
                <IconButton
                  icon={ListChecks}
                  label="Select conversations"
                  onPress={() => (selectMode.value = true)}
                />
              ) : null}
              <Pill
                icon={PenLine}
                label="Compose"
                tone="accent"
                disabled={!mail.mailboxes.value.length || status !== "ready"}
                onPress={() => model.compose()}
              />
            </View>
            {/* The heading names the view; only its actions sit under it. */}
            {category ||
            (canErase && folder === "trash" && !mail.starredOnly.value && shown > 0) ? (
              <View style={[ui.row, { flexWrap: "wrap", gap: 8 }]}>
                {category ? (
                  <AutomationPill
                    model={model}
                    cat={category}
                    open={() => (automationOpen.value = true)}
                  />
                ) : (
                  <Pill
                    label="Empty trash"
                    tone="danger"
                    disabled={mail.busy.value}
                    onPress={() => erasure.trash()}
                  />
                )}
              </View>
            ) : null}
          </>
        )}
        <ListNotices model={model} />
        <View>
          <View
            accessibilityRole="search"
            style={[
              ui.row,
              {
                minHeight: 44,
                paddingLeft: 14,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: colors.line,
                backgroundColor: colors.surface,
                gap: 8,
              },
            ]}
          >
            <Search size={16} color={colors.muted} strokeWidth={1.8} />
            <TextInput
              ref={search}
              accessibilityLabel="Search mail"
              accessibilityHint={`Searching in ${searchScope(mail)}`}
              value={query}
              onChangeText={(text) => (mail.query.value = text)}
              placeholder="Name, address or phrase"
              placeholderTextColor={colors.muted}
              maxLength={200}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
              style={{ flex: 1, color: colors.ink, fontSize: 16, paddingVertical: 10 }}
            />
            {query ? (
              <IconButton icon={X} label="Clear search" size={16} onPress={clearSearch} />
            ) : (
              <View style={{ width: 6 }} />
            )}
          </View>
          {query ? (
            <Text accessibilityLiveRegion="polite" style={[ui.muted, { marginTop: 6 }]}>
              {listing
                ? "Searching…"
                : `${rows.length} ${rows.length === 1 ? "conversation" : "conversations"} in ${searchScope(mail)}${mail.nextCursor.value ? " · more available" : ""}`}
            </Text>
          ) : null}
        </View>
        {!selecting.value ? (
          <FilterRow model={model} review={(item) => (suggestion.value = item)} />
        ) : null}
      </View>
      <View style={ui.screen}>
        {status === "loading" ? (
          <RowsSkeleton label="Loading your mail…" />
        ) : status === "error" ? (
          <View
            accessibilityRole="alert"
            style={[ui.empty, { alignItems: "center", paddingTop: 48 }]}
          >
            <Text accessibilityRole="header" style={[ui.heading, { textAlign: "center" }]}>
              Couldn’t load your mail
            </Text>
            {mail.error.value ? (
              <Text style={[ui.muted, { textAlign: "center" }]}>{mail.error.value}</Text>
            ) : null}
            <Pill label="Try again" onPress={() => void mail.load()} />
          </View>
        ) : (
          <>
            {shown > 0 && (listing || mail.refreshing.value) ? (
              <RefreshPill label={listing ? "Updating" : "Checking for new mail"} />
            ) : null}
            <FlatList
              data={rows}
              keyExtractor={(message) => message.id}
              extraData={selectable}
              style={listing && shown ? { opacity: 0.55 } : undefined}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="on-drag"
              // The refresh pill shows the read; the native spinner never holds the list.
              refreshing={false}
              onRefresh={refresh}
              renderItem={({ item }) => (
                <MessageRow
                  message={item}
                  model={model}
                  checked={checked}
                  selecting={selecting}
                  selectable={selectable}
                  unreadThreads={unreadThreads}
                  toggle={toggle}
                  open={openConversation}
                />
              )}
              ListHeaderComponent={
                listing && !shown ? <RowsSkeleton label="Loading your mail…" /> : null
              }
              ListEmptyComponent={
                listing ? null : (
                  <View style={[ui.empty, { alignItems: "center", paddingTop: 48 }]}>
                    <Inbox size={30} color={colors.muted} strokeWidth={1.3} />
                    <Text accessibilityRole="header" style={[ui.heading, { textAlign: "center" }]}>
                      {emptyTitle}
                    </Text>
                    <Text style={[ui.muted, { textAlign: "center" }]}>{emptyDescription}</Text>
                    {query.trim() ? (
                      <Pill label="Show conversations" onPress={clearSearch} />
                    ) : null}
                    {!query && !mail.categoryId.value && folder === "drafts" ? (
                      <Pill
                        label="Write a message"
                        disabled={!mail.mailboxes.value.length}
                        onPress={() => model.compose()}
                      />
                    ) : null}
                    {!mail.messages.value.length &&
                    !query &&
                    !mail.categoryId.value &&
                    folder === "inbox" &&
                    mail.deliveryMode.value === "local" ? (
                      <>
                        <Pill
                          label="Explore sample mail"
                          busy={mail.busy.value}
                          onPress={() => void mail.demo()}
                        />
                        <Text style={[ui.muted, { fontSize: 12 }]}>
                          Clearly labeled demo conversations.
                        </Text>
                      </>
                    ) : null}
                  </View>
                )
              }
              ListFooterComponent={
                mail.nextCursor.value ? (
                  <View style={{ padding: 20, alignItems: "center" }}>
                    <Pill
                      label="Load older messages"
                      busy={mail.busy.value}
                      onPress={() => void mail.more()}
                    />
                  </View>
                ) : null
              }
            />
          </>
        )}
        <Toast message={toast?.message} dismiss={toast?.dismiss} />
      </View>
      {folderOpen.value ? (
        <FolderSheet model={model} close={() => (folderOpen.value = false)} />
      ) : null}
      {suggestion.value ? (
        <SuggestionSheet
          model={model}
          suggestion={suggestion.value}
          close={() => (suggestion.value = null)}
        />
      ) : null}
      {automationOpen.value && category ? (
        <AutomationSheet
          model={model}
          cat={category}
          close={() => (automationOpen.value = false)}
          openForwarding={() => {
            automationOpen.value = false;
            forwardingOpen.value = true;
          }}
        />
      ) : null}
      {/* Forwarding lives with the other automations (ADR 0251), as on web. */}
      {forwardingOpen.value ? (
        <AutomationsSheet
          model={model}
          close={() => (forwardingOpen.value = false)}
          openMail={(id) => {
            forwardingOpen.value = false;
            void mail.openById(id);
          }}
        />
      ) : null}
      {erasure.trashReview.value ? (
        <ConfirmDialog
          title="Empty trash?"
          body="Everything in Trash and its files will be gone for good. Mail that is still sending, or has an unsent reply, stays."
          confirmLabel="Empty trash"
          cancelLabel="Keep messages"
          danger
          busy={mail.busy.value}
          error={mail.error.value}
          onConfirm={() => {
            const target = erasure.trashReview.peek();
            if (target) void erasure.confirm(target);
          }}
          onCancel={erasure.close}
        >
          {/* Real progress only; the confirm button shows the spinner. */}
          {mail.busy.value && mail.notice.value ? (
            <Text accessibilityLiveRegion="polite" style={ui.muted}>
              {mail.notice.value}
            </Text>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </View>
  );
}
