import { useComputed, useModel } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import {
  AUTO_REPLY_BODY_MAX_LENGTH,
  AUTO_REPLY_SUBJECT_MAX_LENGTH,
  AUTO_REPLY_WINDOW_DAYS,
  SIGNATURE_MAX_LENGTH,
} from "../../../../src/core/contracts/mailbox-settings.ts";
import { MailboxSettingsModel } from "../../../../src/core/models/mailbox-settings.ts";
import type { MobileMailboxModel } from "../../../../src/core/models/mobile-mailbox.ts";
import { api, organizations, session } from "../services";
import { Button, ErrorMessage, Field, Loading, Sheet } from "../components";
import { Pill } from "../calm";
import { useTheme } from "../styles";
import { Choices, ToggleRow, useRefreshOnForeground } from "./filters/controls";
import { autoReplyClock } from "./mailbox/clock";
import { DayField } from "./mailbox/DayField";

/** The result of the last save, beside the button that caused it. */
function Outcome({ model, of }: { model: MailboxSettingsModel; of: "signature" | "auto-reply" }) {
  useSignals();
  const { ui } = useTheme();
  if (model.outcomeOf.value !== of) return null;
  return (
    <>
      <ErrorMessage message={model.saveError.value} />
      {model.notice.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {model.notice.value}
        </Text>
      ) : null}
    </>
  );
}

/**
 * Signature and automatic reply for each of your addresses
 * (ADRs 0231, 0232; docs/mailbox-settings.md).
 */
export function MailboxSettingsSheet({
  model: mailbox,
  close,
}: {
  model: MobileMailboxModel;
  close: () => void;
}) {
  useSignals();
  const { ui, colors } = useTheme();
  const context = useComputed(() => {
    const user = session.user.value?.id,
      org = organizations.activeId.value,
      role = organizations.myRole.value,
      settled =
        session.status.value === "signed-in" &&
        !session.pending.value &&
        organizations.status.value === "ready" &&
        !organizations.switching.value;
    return user && org && role && settled ? `${user}:${org}:${role}` : null;
  });
  const model = useModel(
    () =>
      new MailboxSettingsModel(api, context, autoReplyClock, (id, signature, logo) =>
        mailbox.mail.setMailboxSignature(id, signature, logo),
      ),
  );
  // A return reloads only an untouched page; edits wait for Save or Reload.
  useRefreshOnForeground(
    () => model.load({ quiet: true }),
    () => model.status.peek() === "ready" && !model.busy.peek() && !model.dirty.peek(),
  );
  const selected = model.selected.value,
    draft = model.draft.value,
    status = model.status.value,
    locked = !selected?.canEdit || Boolean(model.busy.value) || model.stale.value,
    zone = selected?.autoReply.timezone || autoReplyClock.timezone();
  return (
    <Sheet
      fullHeight
      title="Signature and auto-reply"
      close={close}
      closeDisabled={Boolean(model.busy.value)}
    >
      <Text style={ui.muted}>
        What goes under your messages, and the reply people get while you are away.
      </Text>
      {status === "loading" || status === "idle" ? <Loading label="Loading settings" /> : null}
      {status === "error" ? (
        <View style={{ gap: 12, alignItems: "flex-start" }}>
          <ErrorMessage message={model.error.value || "Settings could not be loaded."} />
          <Pill label="Try again" onPress={() => void model.load()} />
        </View>
      ) : null}
      {status === "ready" && model.mailboxes.value.length === 0 ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          You have no address yet. Add one under Domains first.
        </Text>
      ) : null}
      {status === "ready" && draft ? (
        <>
          {model.mailboxes.value.length > 1 ? (
            <View style={{ gap: 6 }}>
              <Choices
                label="Address"
                options={model.mailboxes.value.map((box) => ({
                  value: box.mailboxId,
                  label: box.address,
                }))}
                value={model.selectedId.value}
                onChange={(id) => model.choose(id)}
                disabled={Boolean(model.busy.value) || model.dirty.value}
              />
              {model.dirty.value ? (
                <Text style={ui.muted}>Save or reload before choosing another address.</Text>
              ) : null}
            </View>
          ) : (
            <Text style={ui.muted}>For {selected?.address}</Text>
          )}
          {selected?.canEdit === false ? (
            <Text accessibilityLiveRegion="polite" style={ui.muted}>
              These settings can't be changed from this account.
            </Text>
          ) : null}
          {model.stale.value ? (
            <View style={{ gap: 12, alignItems: "flex-start" }}>
              <Text accessibilityLiveRegion="polite" style={ui.muted}>
                These settings may have changed. Reload them before saving again; your unsaved text
                is replaced by the saved version.
              </Text>
              <Pill label="Reload settings" onPress={() => void model.reload()} />
            </View>
          ) : null}
          {/* Sections divided by hairlines: no cards inside the sheet. */}
          <View
            accessibilityLabel="Signature"
            style={{ gap: 10, paddingTop: 16, borderTopWidth: 1, borderColor: colors.line }}
          >
            <Text accessibilityRole="header" style={ui.heading}>
              Signature
            </Text>
            <Field
              label="Signature text"
              value={draft.signature}
              onChangeText={(text) => model.update({ signature: text })}
              maxLength={SIGNATURE_MAX_LENGTH}
              editable={!locked}
              multiline
            />
            <Text style={ui.muted}>
              Added under new messages and replies. You can edit it in each message.
            </Text>
            <Field
              label="Logo image URL"
              value={draft.signatureLogoUrl}
              onChangeText={(text) => model.update({ signatureLogoUrl: text })}
              maxLength={2048}
              editable={!locked}
            />
            <Text style={ui.muted}>
              Optional HTTPS image for new signed messages. Recipients may block remote images.
            </Text>
            <Outcome model={model} of="signature" />
            <View style={{ alignItems: "flex-start" }}>
              <Button
                label="Save signature"
                busy={model.busy.value === "signature"}
                disabled={locked || !model.signatureDirty.value}
                onPress={() => void model.saveSignature()}
              />
            </View>
          </View>
          <View
            accessibilityLabel="Automatic reply"
            style={{ gap: 10, paddingTop: 16, borderTopWidth: 1, borderColor: colors.line }}
          >
            <View style={[ui.row, { flexWrap: "wrap" }]}>
              <Text accessibilityRole="header" style={[ui.heading, ui.grow]}>
                Automatic reply
              </Text>
              {selected?.autoReply.enabled ? (
                <Text testID="auto-reply-state" style={ui.muted}>
                  {selected.autoReply.active ? "On now" : "On, outside its dates"}
                </Text>
              ) : null}
            </View>
            <ToggleRow
              label="Reply automatically to mail sent to this address"
              value={draft.enabled}
              onChange={(enabled) => model.update({ enabled })}
              disabled={locked}
            />
            <Field
              label="Subject"
              value={draft.subject}
              onChangeText={(text) => model.update({ subject: text })}
              maxLength={AUTO_REPLY_SUBJECT_MAX_LENGTH}
              editable={!locked}
            />
            <Text style={ui.muted}>
              Leave it empty to answer with "Auto:" and the subject of the message.
            </Text>
            <Field
              label="Reply"
              value={draft.body}
              onChangeText={(text) => model.update({ body: text })}
              maxLength={AUTO_REPLY_BODY_MAX_LENGTH}
              editable={!locked}
              multiline
            />
            <DayField
              label="First day"
              emptyLabel="Starts now"
              value={draft.firstDay}
              zone={zone}
              disabled={locked}
              onChange={(firstDay) => model.update({ firstDay })}
            />
            <DayField
              label="Last day"
              emptyLabel="Until turned off"
              value={draft.lastDay}
              min={draft.firstDay || undefined}
              zone={zone}
              disabled={locked}
              onChange={(lastDay) => model.update({ lastDay })}
            />
            <Text style={ui.muted}>
              Dates are optional and use {zone} time. Without a first day it starts now; without a
              last day it stays on until you turn it off.
            </Text>
            {model.autoReplyProblem.value ? (
              <Text accessibilityLiveRegion="polite" style={ui.fieldError}>
                {model.autoReplyProblem.value}
              </Text>
            ) : null}
            <Text style={ui.muted}>
              Each sender gets one reply every {AUTO_REPLY_WINDOW_DAYS} days. Newsletters, automatic
              mail, spam and senders that cannot be verified get none. Replies appear in Sent and
              count toward your sending limit.
            </Text>
            <Outcome model={model} of="auto-reply" />
            <View style={{ alignItems: "flex-start" }}>
              <Button
                label="Save automatic reply"
                busy={model.busy.value === "auto-reply"}
                disabled={
                  locked || !model.autoReplyDirty.value || Boolean(model.autoReplyProblem.value)
                }
                onPress={() => void model.saveAutoReply()}
              />
            </View>
          </View>
        </>
      ) : null}
    </Sheet>
  );
}
