import { useComputed, useModel, useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  ArrowLeft,
  ArrowUpRight,
  CalendarDays,
  Ellipsis,
  Filter,
  ListTodo,
} from "lucide-react-native";
import type { Mail } from "../../../../src/core/contracts/mail.ts";
import type { MobileMailboxModel } from "../../../../src/core/models/mobile-mailbox.ts";
import { MailErasureReviewModel } from "../../../../src/core/models/mail-erasure-review.ts";
import { readerView, streamAuthor } from "../../../../src/core/mail-stream.ts";
import { BETA_SURFACES } from "../../../../src/core/product-surfaces.ts";
import { organizations, session } from "../services";
import { Button, ErrorMessage, Sheet } from "../components";
import { ConfirmDialog, IconButton, Pill, Toast, type IconType } from "../calm";
import { useTheme } from "../styles";
import { NotionSheet } from "../screens/Notion";
import { NotionTaskSheet } from "../screens/NotionTask";
import { MailSendRecovery } from "../SendRecovery";
import { AutomationsSheet } from "../settings/Filters";
import { ReaderToolbar } from "./reader/Toolbar";
import { ReaderCategory } from "./reader/Category";
import { ConversationHistory } from "./reader/History";
import { MailBody } from "./reader/MailBody";
import { MailAttachments, MailOriginal } from "./reader/Files";
import { MailInvitation } from "./reader/Invitation";
import {
  AutomaticSpamNotice,
  FilteredNotice,
  HeldSendPanel,
  MailHeaders,
  SenderLine,
} from "./reader/Notices";
import { eventSummary } from "./reader/format";

/** One opened conversation, laid out like the web reader (MessageReader/MessageArticle). */
export function Reader({ model, message }: { model: MobileMailboxModel; message: Mail }) {
  useSignals();
  const { ui, colors } = useTheme();
  const { mail, conversations } = model;
  const moreOpen = useSignal(false),
    taskOpen = useSignal(false),
    taskSettingsOpen = useSignal(false),
    filterLike = useSignal(false);
  // The same user:workspace key the mailbox shell scopes its models with.
  const context = useComputed(() => {
    const user = session.user.value?.id,
      workspace = organizations.activeId.value;
    return user && workspace ? `${user}:${workspace}` : null;
  });
  // A destructive review belongs to one settled account, workspace and role (web: deliveryContext).
  const eraseContext = useComputed(() => {
    const key = context.value,
      role = organizations.myRole.value,
      signedIn = session.status.value === "signed-in",
      pending = session.pending.value,
      ready = organizations.status.value === "ready",
      switching = organizations.switching.value;
    return key && role && signedIn && !pending && ready && !switching ? `${key}:${role}` : null;
  });
  const erasure = useModel(
    () => new MailErasureReviewModel(mail, eraseContext, organizations.activeId),
  );
  const rows = conversations.messages.value,
    at = rows.findIndex((row) => row.id === message.id),
    earlier = at < 0 ? [] : rows.slice(0, at),
    later = at < 0 ? [] : rows.slice(at + 1);
  const view = readerView(mail.categories.value, message);
  const author = streamAuthor(message);
  const parentId = conversations.selected.value?.parentMailId;
  const linked = mail.events.value.filter((event) => event.sourceMailId === message.id);
  const forever = erasure.messageReview.value;
  const close = () => (mail.selectedId.value = null);
  return (
    <View style={ui.screen}>
      <ReaderToolbar
        mail={mail}
        message={message}
        canErase={organizations.canManage.value}
        reviewDeletion={() => erasure.message(message)}
        close={close}
      />
      <ScrollView
        key={message.id}
        style={ui.screen}
        contentContainerStyle={[ui.content, { paddingBottom: 32 }]}
      >
        <View style={{ gap: 10 }}>
          <Text accessibilityRole="header" selectable style={[ui.title, { fontSize: 22 }]}>
            {message.subject || "(No subject)"}
          </Text>
          {message.isDemo ? (
            <Text
              style={{
                alignSelf: "flex-start",
                color: colors.muted,
                backgroundColor: colors.bubble,
                fontSize: 12,
                paddingHorizontal: 10,
                paddingVertical: 3,
                borderRadius: 999,
                overflow: "hidden",
              }}
            >
              Sample message
            </Text>
          ) : null}
          <ReaderCategory mail={mail} message={message} />
        </View>
        <ErrorMessage message={mail.error.value} />
        {parentId ? (
          <Pill
            label="From group conversation"
            icon={ArrowLeft}
            onPress={() => void mail.openById(parentId)}
          />
        ) : null}
        {conversations.nextCursor.value ? (
          <Pill
            label="Load earlier messages"
            busy={conversations.loadingEarlier.value}
            onPress={() => void conversations.earlier()}
          />
        ) : null}
        {conversations.error.value ? (
          <View style={{ gap: 8 }}>
            <ErrorMessage message={conversations.error.value} />
            <Pill label="Try again" onPress={() => void conversations.refresh()} />
          </View>
        ) : null}
        <ConversationHistory messages={earlier} context={context.value} />
        <AutomaticSpamNotice mail={mail} message={message} />
        <FilteredNotice message={message} />
        <View style={{ gap: 6 }}>
          <SenderLine message={message} compact={view === "page" && author === "theirs"} />
          <MailHeaders message={message} />
        </View>
        {author === "draft" ? <Text style={ui.draftLabel}>Draft · not sent</Text> : null}
        <MailInvitation
          key={`invitation:${message.id}`}
          mailId={message.id}
          files={model.readerFiles}
          onChanged={() => void mail.reloadLinkedEvents()}
        />
        <MailBody key={`body:${message.id}`} message={message} view={view} />
        {message.hasOriginal && message.contentTruncated ? (
          <MailOriginal actions={model.readerFileActions} />
        ) : null}
        <MailAttachments
          key={`files:${message.id}`}
          files={model.readerFiles}
          actions={model.readerFileActions}
        />
        <ConversationHistory messages={later} context={context.value} />
        {linked.length ? (
          <View style={{ gap: 8 }}>
            {linked.map((event) => (
              <LinkedRow
                key={event.id}
                icon={CalendarDays}
                title={event.title}
                detail={eventSummary(event)}
                onPress={() => void model.editEvent(event.id)}
              />
            ))}
            {mail.linkedNextCursor.value ? (
              <Pill label="Load more linked events" onPress={() => void mail.moreLinkedEvents()} />
            ) : null}
          </View>
        ) : null}
        <HeldSendPanel
          mail={mail}
          message={message}
          edit={(draft) => model.compose(draft, false)}
        />
        <MailSendRecovery
          model={model.deliveryRecovery}
          message={message}
          canManage={model.canReview.value}
        />
      </ScrollView>
      <View style={[ui.footer, ui.row]}>
        <View style={ui.grow}>
          <Button
            wide
            label={message.folder === "drafts" ? "Edit draft" : "Reply"}
            disabled={message.folder === "drafts" && message.deliveryState !== "idle"}
            onPress={() => model.compose(message, message.folder !== "drafts")}
          />
        </View>
        {message.folder !== "drafts" ? (
          <Pill label="Reply all" onPress={() => model.compose(message, "all")} />
        ) : null}
        <IconButton icon={Ellipsis} label="More actions" onPress={() => (moreOpen.value = true)} />
      </View>
      {/* Confirmations float at the foot, just above the reply bar (DESIGN.md). */}
      <View
        pointerEvents="box-none"
        style={{ position: "absolute", bottom: 72, left: 0, right: 0, height: 64 }}
      >
        <Toast message={mail.notice.value} dismiss={() => (mail.notice.value = "")} />
      </View>
      {moreOpen.value ? (
        <Sheet title="More actions" close={() => (moreOpen.value = false)}>
          <LinkedRow
            plain
            icon={CalendarDays}
            title="Create event"
            onPress={() => {
              moreOpen.value = false;
              model.createEvent(message);
            }}
          />
          {/* Owners and admins change automations (ADR 0233, 0251), as on web. */}
          {organizations.canManage.value &&
          message.originFolder === "inbox" &&
          message.folder !== "drafts" &&
          !message.isDemo ? (
            <LinkedRow
              plain
              icon={Filter}
              title="Automate messages like this"
              onPress={() => {
                moreOpen.value = false;
                filterLike.value = true;
              }}
            />
          ) : null}
          {BETA_SURFACES.notion ? (
            <LinkedRow
              plain
              icon={ListTodo}
              title="Notion task"
              disabled={!session.user.value?.emailVerified || organizations.switching.value}
              onPress={() => {
                moreOpen.value = false;
                taskOpen.value = true;
              }}
            />
          ) : null}
        </Sheet>
      ) : null}
      {filterLike.value ? (
        <AutomationsSheet
          model={model}
          likeMailId={message.id}
          close={() => (filterLike.value = false)}
        />
      ) : null}
      {forever ? (
        <ConfirmDialog
          title="Delete this message forever?"
          body={`“${forever.subject || "(No subject)"}” and its files will be gone for good.`}
          confirmLabel="Delete forever"
          cancelLabel="Keep message"
          danger
          busy={mail.busy.value}
          error={mail.error.value}
          onConfirm={() => void erasure.confirm(forever)}
          onCancel={() => erasure.close()}
        />
      ) : null}
      {BETA_SURFACES.notion && taskOpen.value ? (
        <NotionTaskSheet
          key={message.id}
          message={message}
          close={() => {
            taskOpen.value = false;
          }}
          onSettings={() => {
            taskOpen.value = false;
            taskSettingsOpen.value = true;
          }}
        />
      ) : null}
      {BETA_SURFACES.notion && taskSettingsOpen.value ? (
        <NotionSheet
          close={() => {
            taskSettingsOpen.value = false;
            taskOpen.value = true;
          }}
        />
      ) : null}
    </View>
  );
}

/** A tappable row with an icon: linked events and menu actions. */
function LinkedRow({
  icon: Icon,
  title,
  detail,
  disabled,
  plain,
  onPress,
}: {
  icon: IconType;
  title: string;
  detail?: string;
  disabled?: boolean;
  /** A menu action: a plain row, no card edge. */
  plain?: boolean;
  onPress: () => void;
}) {
  const { colors, ui } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={detail ? `${title}, ${detail}` : title}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        ui.row,
        {
          minHeight: 48,
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderRadius: 12,
          borderWidth: plain ? 0 : 1,
          borderColor: colors.line,
          backgroundColor: pressed ? colors.selection : plain ? "transparent" : colors.surface,
          opacity: disabled ? 0.5 : 1,
        },
      ]}
    >
      <Icon size={18} color={colors.ink} strokeWidth={1.8} />
      <View style={ui.grow}>
        <Text style={[ui.body, { fontWeight: plain ? "500" : "600" }]} numberOfLines={1}>
          {title}
        </Text>
        {detail ? <Text style={ui.muted}>{detail}</Text> : null}
      </View>
      {detail ? <ArrowUpRight size={16} color={colors.muted} strokeWidth={1.8} /> : null}
    </Pressable>
  );
}
