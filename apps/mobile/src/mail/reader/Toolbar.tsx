import { useSignals } from "@preact/signals-react/runtime";
import { View } from "react-native";
import {
  ArrowLeft,
  FileText,
  Flame,
  Inbox,
  Mail as MailIcon,
  Send,
  ShieldAlert,
  Star,
  Trash2,
} from "lucide-react-native";
import type { Mail } from "../../../../../src/core/contracts/mail.ts";
import type { MailModel } from "../../../../../src/core/models/mail.ts";
import { IconButton } from "../../calm";
import { useTheme } from "../../styles";
import { usePressed } from "../../pressed";

/** Web's reader toolbar: back, restore from Trash, trash, read state, spam and star. */
export function ReaderToolbar({
  mail,
  message,
  canErase,
  reviewDeletion,
  close,
}: {
  mail: MailModel;
  message: Mail;
  /** Only owners and admins erase shared mail forever (ADR 0148). */
  canErase: boolean;
  reviewDeletion: () => void;
  close: () => void;
}) {
  useSignals();
  const { colors, ui } = useTheme();
  const busy = mail.busy.value;
  const pressed = usePressed();
  const restoreLabel =
    message.originFolder === "drafts"
      ? "Restore draft"
      : message.originFolder === "sent"
        ? "Move to Sent"
        : message.spamVerdict === "spam"
          ? "Move to Spam"
          : "Move to inbox";
  const RestoreIcon =
    message.originFolder === "drafts"
      ? FileText
      : message.originFolder === "sent"
        ? Send
        : message.spamVerdict === "spam"
          ? ShieldAlert
          : Inbox;
  const canFlag =
    message.originFolder === "inbox" &&
    message.deliveryState === "idle" &&
    message.folder !== "sent" &&
    message.folder !== "drafts";
  const spam = message.spamVerdict === "spam";
  return (
    <View
      style={[
        ui.row,
        {
          gap: 0,
          paddingHorizontal: 8,
          paddingVertical: 2,
          borderBottomWidth: 1,
          borderColor: colors.line,
        },
      ]}
    >
      <IconButton icon={ArrowLeft} label="Back to inbox" onPress={close} />
      <View style={[ui.row, ui.grow, { gap: 0, justifyContent: "center" }]}>
        {message.folder === "trash" ? (
          <IconButton
            icon={RestoreIcon}
            label={restoreLabel}
            disabled={busy}
            busy={pressed.busy("restore", busy)}
            onPress={() => void pressed.press("restore", () => mail.restore(message.id))}
          />
        ) : null}
        {message.folder !== "trash" ? (
          <IconButton
            icon={Trash2}
            label="Move message to trash"
            disabled={busy}
            busy={pressed.busy("trash", busy)}
            onPress={() =>
              void pressed.press("trash", () => mail.patch(message.id, { folder: "trash" }))
            }
          />
        ) : canErase ? (
          <IconButton
            icon={Trash2}
            label="Delete forever"
            disabled={busy}
            onPress={reviewDeletion}
          />
        ) : null}
        <IconButton
          icon={MailIcon}
          label={message.unread ? "Mark as read" : "Mark as unread"}
          disabled={busy}
          busy={pressed.busy("read", busy)}
          onPress={() =>
            void pressed.press("read", () => mail.patch(message.id, { unread: !message.unread }))
          }
        />
        {canFlag ? (
          <IconButton
            icon={Flame}
            label={spam ? "Not spam" : "Mark as spam"}
            active={spam}
            activeColor={colors.danger}
            disabled={busy || mail.status.value !== "ready"}
            busy={pressed.busy("spam", busy)}
            onPress={() =>
              void pressed.press("spam", () => mail.setSpam(message, spam ? "not_spam" : "spam"))
            }
          />
        ) : null}
      </View>
      <IconButton
        icon={Star}
        label={message.starred ? "Unstar message" : "Star message"}
        active={message.starred}
        activeColor={colors.accent}
        disabled={busy}
        busy={pressed.busy("star", busy)}
        onPress={() =>
          void pressed.press("star", () => mail.patch(message.id, { starred: !message.starred }))
        }
      />
    </View>
  );
}
