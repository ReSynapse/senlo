import { useSignals } from "@preact/signals-react/runtime";
import { FileText, X } from "lucide-react-native";
import { Pressable, Text, View } from "react-native";
import {
  formatStorageBytes,
  SERVICE_POLICY,
} from "../../../../../src/core/contracts/service-policy.ts";
import type { MobileMailboxModel } from "../../../../../src/core/models/mobile-mailbox.ts";
import { Pill } from "../../calm";
import { ErrorMessage } from "../../components";
import { useTheme } from "../../styles";
import { CONFIRMATION } from "./format";

function Dismiss({ label, onPress, color }: { label: string; onPress: () => void; color: string }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={10}
      onPress={onPress}
      style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
    >
      <X size={16} color={color} strokeWidth={1.8} />
    </Pressable>
  );
}

/**
 * The notices web's mailbox shows above the list: storage from its warning
 * threshold, a mail error with Reload, warnings that stay until dismissed, and
 * an unsaved message to resume. Plain confirmations float as a toast instead.
 */
export function ListNotices({ model }: { model: MobileMailboxModel }) {
  useSignals();
  const { ui, colors } = useTheme();
  const { mail, composer } = model;
  const usage = mail.storage.value;
  const storage =
    usage && usage.usedBytes >= usage.quotaBytes * SERVICE_POLICY.storageWarningRatio
      ? usage.usedBytes >= usage.quotaBytes
        ? `Storage is full (${formatStorageBytes(usage.quotaBytes)}). New mail is returned to senders until you delete messages or empty Trash.`
        : `Storage is ${Math.floor((usage.usedBytes / usage.quotaBytes) * 100)}% full: ${formatStorageBytes(usage.usedBytes)} of ${formatStorageBytes(usage.quotaBytes)}. Delete messages or empty Trash to keep receiving mail.`
      : null;
  const error = mail.error.value;
  const notice = mail.notice.value;
  const warning = notice && !CONFIRMATION.test(notice) ? notice : null;
  const banner = { padding: 12, paddingLeft: 14, borderRadius: 14, gap: 8 } as const;
  return (
    <>
      {storage ? (
        <Text
          accessibilityRole="text"
          accessibilityLiveRegion="polite"
          style={[ui.muted, banner, { backgroundColor: colors.bubble, color: colors.ink }]}
        >
          {storage}
        </Text>
      ) : null}
      {error && mail.status.value !== "error" ? (
        <View accessibilityRole="alert" style={[banner, { backgroundColor: colors.dangerSurface }]}>
          <View style={[ui.row, { alignItems: "flex-start" }]}>
            <Text style={[ui.grow, { color: colors.danger, lineHeight: 21 }]}>{error}</Text>
            <Dismiss
              label="Dismiss error"
              color={colors.danger}
              onPress={() => (mail.error.value = null)}
            />
          </View>
          <Pill
            label="Reload mailbox"
            disabled={mail.busy.value}
            busy={mail.refreshing.value}
            onPress={() => {
              mail.error.value = null;
              void (mail.status.peek() === "ready" ? mail.refreshMail() : mail.load());
            }}
          />
        </View>
      ) : null}
      {warning ? (
        <View
          accessibilityRole="text"
          accessibilityLiveRegion="polite"
          style={[banner, ui.row, { backgroundColor: colors.selection, alignItems: "flex-start" }]}
        >
          <Text style={[ui.body, ui.grow, { fontSize: 15, lineHeight: 21 }]}>{warning}</Text>
          <Dismiss
            label="Dismiss notification"
            color={colors.ink}
            onPress={() => (mail.notice.value = "")}
          />
        </View>
      ) : null}
      {composer.dirty.value && !composer.opened.value ? (
        <View accessibilityRole="text" style={[banner, { backgroundColor: colors.selection }]}>
          <View style={ui.row}>
            <FileText size={17} color={colors.ink} strokeWidth={1.8} />
            <Text style={[ui.body, ui.grow, { fontSize: 15 }]}>You have an unsaved message.</Text>
          </View>
          <View style={ui.wrap}>
            <Pill label="Resume draft" onPress={() => composer.resume()} />
            <Pill
              label="Discard"
              onPress={() => (model.replacement.value = { mailboxId: composer.fromId.peek() })}
            />
          </View>
        </View>
      ) : null}
      {!composer.opened.value ? <ErrorMessage message={composer.recoveryError.value} /> : null}
    </>
  );
}
