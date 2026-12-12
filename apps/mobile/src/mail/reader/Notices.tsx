import { useSignals } from "@preact/signals-react/runtime";
import { Pressable, Text, View } from "react-native";
import { CalendarClock, Filter, ShieldAlert } from "lucide-react-native";
import type { Mail } from "../../../../../src/core/contracts/mail.ts";
import type { MailModel } from "../../../../../src/core/models/mail.ts";
import { isHeld, laterLabel } from "../../../../../src/core/mail-later.ts";
import { streamAuthor } from "../../../../../src/core/mail-stream.ts";
import { Avatar, Pill, type IconType } from "../../calm";
import { useTheme } from "../../styles";
import { usePressed } from "../../pressed";
import { authorLabel, sentLabel } from "./format";

/** One soft line with an icon, like web's `.spam-moved`. */
function SoftLine({
  icon: Icon,
  label,
  action,
}: {
  icon: IconType;
  label: string;
  action?: { label: string; onPress: () => void; disabled?: boolean };
}) {
  const { colors, ui } = useTheme();
  return (
    <View
      style={[
        ui.row,
        {
          alignSelf: "flex-start",
          flexWrap: "wrap",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 6,
          borderRadius: 999,
          backgroundColor: colors.selection,
        },
      ]}
    >
      <Icon size={14} color={colors.ink} strokeWidth={1.8} />
      <Text style={{ color: colors.ink, fontSize: 13 }}>{label}</Text>
      {action ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: Boolean(action.disabled) }}
          disabled={action.disabled}
          onPress={action.onPress}
          hitSlop={12}
          style={{ minHeight: 32, justifyContent: "center", opacity: action.disabled ? 0.5 : 1 }}
        >
          <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "600" }}>
            {action.label}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** A calm line on mail the filter moved, with the one action that undoes it. */
export function AutomaticSpamNotice({ mail, message }: { mail: MailModel; message: Mail }) {
  useSignals();
  if (
    message.folder !== "spam" ||
    message.spamVerdict !== "spam" ||
    message.spamSource !== "automatic" ||
    message.deliveryState !== "idle"
  )
    return null;
  return (
    <SoftLine
      icon={ShieldAlert}
      label="Moved to Spam automatically."
      action={{
        label: "Not spam",
        disabled: mail.busy.value || mail.status.value !== "ready",
        onPress: () => void mail.setSpam(message, "not_spam"),
      }}
    />
  );
}

/** The quiet line on a message a filter acted on when it arrived (ADR 0233). */
export function FilteredNotice({ message }: { message: Mail }) {
  if (!message.filterId || message.folder === "spam") return null;
  return <SoftLine icon={Filter} label="An automation handled this message." />;
}

/** The sender with avatar and the date; your mail and drafts sit on the right as "You". */
export function SenderLine({ message, compact }: { message: Mail; compact?: boolean }) {
  const { ui } = useTheme();
  const author = authorLabel(message);
  const theirs = streamAuthor(message) === "theirs";
  return (
    <View style={[ui.row, { flexDirection: theirs ? "row" : "row-reverse" }]}>
      <Avatar
        name={message.senderName || message.from}
        address={message.from}
        size={compact ? 32 : 40}
      />
      <View style={[ui.grow, { alignItems: theirs ? "flex-start" : "flex-end" }]}>
        <Text selectable style={[ui.body, { fontWeight: "600" }]} numberOfLines={1}>
          {author}
        </Text>
        {author !== message.from ? (
          <Text selectable style={ui.muted} numberOfLines={1}>
            {message.from}
          </Text>
        ) : null}
      </View>
      <Text style={[ui.muted, { fontSize: 12 }]}>{sentLabel(message.receivedAt)}</Text>
    </View>
  );
}

/** Recipients on one quiet line under the sender. */
export function MailHeaders({ message }: { message: Mail }) {
  const { ui } = useTheme();
  const ownCopy = message.originFolder === "drafts" || message.originFolder === "sent";
  const to =
    message.headersKnown && message.originFolder !== "drafts"
      ? (message.headerTo ?? []).join(", ") || "No To header"
      : message.to || "Not set";
  const parts = [`To: ${to}`];
  if (message.cc) parts.push(`CC: ${message.cc}`);
  if (ownCopy && message.bcc) parts.push(`BCC (your copy only): ${message.bcc}`);
  return (
    <Text
      selectable
      accessibilityLabel={`Message recipients. ${parts.join(". ")}`}
      style={[ui.muted, { fontSize: 12, lineHeight: 18 }]}
    >
      {parts.join("   ")}
    </Text>
  );
}

/** When a held draft goes out, or why it came back to Drafts (ADR 0218). */
export function HeldSendPanel({
  mail,
  message,
  edit,
}: {
  mail: MailModel;
  message: Mail;
  /** Opens the returned draft in the editor. */
  edit: (draft: Mail) => unknown;
}) {
  useSignals();
  const { colors, ui } = useTheme();
  const pressed = usePressed();
  if (isHeld(message) && message.scheduledSendAt)
    return (
      <View
        accessibilityLabel="Scheduled send"
        style={[ui.card, { padding: 14, backgroundColor: colors.selection, borderWidth: 0 }]}
      >
        <View style={ui.row}>
          <CalendarClock size={16} color={colors.ink} strokeWidth={1.8} />
          <Text style={ui.body}>Sends {laterLabel(message.scheduledSendAt)}</Text>
        </View>
        <View style={ui.wrap}>
          <Pill
            label="Send now"
            tone="accent"
            disabled={mail.busy.value}
            busy={pressed.busy("now", mail.busy.value)}
            onPress={() => void pressed.press("now", () => mail.sendScheduledNow(message.id))}
          />
          <Pill
            label="Cancel and edit"
            disabled={mail.busy.value}
            busy={pressed.busy("edit", mail.busy.value)}
            onPress={() =>
              void pressed.press("edit", async () => {
                const draft = await mail.cancelScheduled(message.id);
                if (draft) {
                  mail.folder.value = "drafts";
                  mail.open(draft);
                  edit(draft);
                }
              })
            }
          />
        </View>
      </View>
    );
  if (message.folder === "drafts" && message.deliveryState === "idle" && message.scheduledSendError)
    return (
      <Text accessibilityRole="alert" style={ui.alert}>
        Not sent
        {message.scheduledSendAt ? ` at ${laterLabel(message.scheduledSendAt)}` : ""}:{" "}
        {message.scheduledSendError}
      </Text>
    );
  return null;
}
