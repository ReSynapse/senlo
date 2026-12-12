import { useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import type { ReadonlySignal } from "@preact/signals-core";
import { ScrollView, Text, View } from "react-native";
import type { Mail } from "../../../src/core/contracts/mail.ts";
import type { MobileMailboxModel } from "../../../src/core/models/mobile-mailbox.ts";
import type { PendingSendIntent } from "../../../src/core/models/send-intents.ts";
import {
  needsSendCheck,
  sendAttemptLabel,
  type MailSendRecoveryModel,
} from "../../../src/core/models/mail-send-recovery.ts";
import { Button, ErrorMessage, Sheet } from "./components";
import { useTheme } from "./styles";
import { ToggleRow } from "./settings/filters/controls";
import { usePressed } from "./pressed";

function Acknowledgement({
  label,
  checked,
  disabled,
  toggle,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  toggle(): void;
}) {
  return <ToggleRow label={label} value={checked} disabled={disabled} onChange={toggle} />;
}

export function PendingSendRequests({
  model,
  scope,
}: {
  model: MobileMailboxModel;
  scope: ReadonlySignal<string | null>;
}) {
  useSignals();
  const { ui, colors } = useTheme(),
    { sendIntents: intents, mail } = model;
  const retry = useSignal<PendingSendIntent | null>(null),
    action = useSignal<"retry" | "retire">("retry"),
    reviewedRevision = useSignal<number | null>(null),
    acknowledged = useSignal(false),
    shown = useSignal(20),
    pressed = usePressed();
  const matchesDraft = (record: PendingSendIntent, kind: "retry" | "retire" = "retry") => {
    const selected = mail.selected.value;
    return Boolean(
      scope.value &&
      intents.ready.value &&
      intents.pendingRecords.value.some(
        (item) =>
          item.intentId === record.intentId &&
          item.mailId === record.mailId &&
          item.revision === record.revision,
      ) &&
      intents.missing.value.includes(record.intentId) &&
      selected?.id === record.mailId &&
      (kind === "retry"
        ? selected.sendRevision === record.revision
        : typeof selected.sendRevision === "number" && selected.sendRevision > record.revision) &&
      selected.folder === "drafts" &&
      selected.deliveryState === "idle",
    );
  };
  useSignalEffect(() => {
    void scope.value;
    retry.value = null;
    reviewedRevision.value = null;
    acknowledged.value = false;
    shown.value = 20;
  });
  useSignalEffect(() => {
    // Track every eligibility input, even before a retry sheet is open.
    void intents.pendingRecords.value;
    void intents.missing.value;
    void intents.ready.value;
    const selected = mail.selected.value,
      kind = action.value,
      record = retry.peek();
    if (
      record &&
      (!matchesDraft(record, kind) || selected?.sendRevision !== reviewedRevision.peek())
    ) {
      retry.value = null;
      reviewedRevision.value = null;
      acknowledged.value = false;
    }
  });
  const blocked =
    intents.busy.value ||
    mail.busy.value ||
    model.composer.saving.value ||
    model.draftFileActions.busy.value;
  const writeBlocked = () =>
    intents.busy.peek() ||
    mail.busy.peek() ||
    model.composer.saving.peek() ||
    model.draftFileActions.busy.peek();
  const record = retry.value;
  if (!scope.value || (!intents.unconfirmedRecords.value.length && !intents.error.value))
    return null;
  return (
    <View style={ui.card}>
      <ScrollView style={{ maxHeight: 260 }} contentContainerStyle={{ gap: 12 }}>
        <Text accessibilityRole="header" style={ui.heading}>
          Not sure these sent
        </Text>
        <Text style={ui.muted}>
          A send may have gone through before the app heard back. Check it before sending again.
        </Text>
        <ErrorMessage message={intents.error.value} />
        {!intents.ready.value ? (
          <Button
            label="Try again"
            accessibilityLabel="Reload saved sends"
            kind="quiet"
            busy={intents.busy.value}
            onPress={() => {
              intents.reloadLocal();
            }}
          />
        ) : null}
        {intents.unconfirmedRecords.value.slice(0, shown.value).map((item) => (
          <View
            key={item.intentId}
            style={{ gap: 8, paddingTop: 12, borderTopWidth: 1, borderColor: colors.line }}
          >
            <Text style={ui.body}>Draft version {item.revision}</Text>
            <View style={ui.wrap}>
              <Button
                label="Check"
                accessibilityLabel={`Check send of draft version ${item.revision}`}
                kind="quiet"
                disabled={blocked || !intents.ready.value}
                busy={pressed.busy(`check:${item.intentId}`, intents.busy.value)}
                onPress={() =>
                  void pressed.press(`check:${item.intentId}`, () => intents.check(item))
                }
              />
              <Button
                label="Open draft"
                kind="quiet"
                disabled={blocked}
                onPress={() => {
                  model.section.value = "mail";
                  void mail.openById(item.mailId);
                }}
              />
            </View>
            {intents.missing.value.includes(item.intentId) ? (
              <>
                <Text style={ui.muted}>
                  No send was recorded. Open the draft and review it before trying again.
                </Text>
                <Button
                  label="Try the same send again"
                  kind="quiet"
                  disabled={blocked || !matchesDraft(item)}
                  onPress={() => {
                    if (!writeBlocked() && matchesDraft(item)) {
                      action.value = "retry";
                      reviewedRevision.value = mail.selected.peek()?.sendRevision ?? null;
                      retry.value = item;
                      acknowledged.value = false;
                    }
                  }}
                />
                {matchesDraft(item, "retire") ? (
                  <>
                    <Text style={ui.muted}>
                      This draft changed since. Remove the old send before sending the new version.
                    </Text>
                    <Button
                      label="Remove old send"
                      kind="quiet"
                      disabled={blocked}
                      onPress={() => {
                        if (!writeBlocked() && matchesDraft(item, "retire")) {
                          action.value = "retire";
                          reviewedRevision.value = mail.selected.peek()?.sendRevision ?? null;
                          retry.value = item;
                          acknowledged.value = false;
                        }
                      }}
                    />
                  </>
                ) : null}
              </>
            ) : null}
          </View>
        ))}
        {shown.value < intents.unconfirmedRecords.value.length ? (
          <Button
            label="Show more"
            kind="quiet"
            onPress={() => {
              shown.value += 20;
            }}
          />
        ) : null}
      </ScrollView>
      {record ? (
        <Sheet
          title={action.value === "retire" ? "Remove the old send?" : "Send this draft again?"}
          closeDisabled={intents.busy.value}
          close={() => {
            retry.value = null;
            reviewedRevision.value = null;
            acknowledged.value = false;
          }}
          error={intents.error.value}
          footer={
            <Button
              label={action.value === "retire" ? "Remove old send" : "Send again"}
              busy={intents.busy.value}
              disabled={blocked || !acknowledged.value || !matchesDraft(record, action.value)}
              onPress={() => {
                const kind = action.peek();
                if (!writeBlocked() && acknowledged.peek() && matchesDraft(record, kind)) {
                  if (kind === "retire") void intents.retireSuperseded(record);
                  else void intents.retry(record);
                }
              }}
            />
          }
        >
          <Text style={ui.body}>
            {action.value === "retire"
              ? "This removes the send for an earlier version of this draft. It sends nothing; send the new version yourself."
              : "This sends the same saved draft again. It only goes out if the first send never reached the server."}
          </Text>
          <Text selectable style={ui.body}>
            {mail.selected.value?.subject || "No subject"}
          </Text>
          <Text selectable style={ui.muted}>
            To: {mail.selected.value?.to || "None"}
            {mail.selected.value?.cc ? `\nCC: ${mail.selected.value.cc}` : ""}
            {mail.selected.value?.bcc ? `\nBCC (your copy only): ${mail.selected.value.bcc}` : ""}
          </Text>
          <Acknowledgement
            label={
              action.value === "retire"
                ? "I understand this sends nothing."
                : "I reviewed this draft and want to send it again."
            }
            checked={acknowledged.value}
            disabled={blocked}
            toggle={() => {
              acknowledged.value = !acknowledged.peek();
            }}
          />
        </Sheet>
      ) : null}
    </View>
  );
}

export function MailSendRecovery({
  model,
  message,
  canManage,
}: {
  model: MailSendRecoveryModel;
  message: Mail;
  canManage: boolean;
}) {
  useSignals();
  const { ui } = useTheme(),
    review = model.review.value,
    stuck = message.folder === "drafts" && message.deliveryState !== "idle",
    open = model.attempts.value.filter(needsSendCheck);
  // Settled sends need no explanation; only unresolved ones show a card.
  if (!stuck && !open.length) return null;
  const title =
    review?.kind === "adopt"
      ? "Start review"
      : review?.outcome === "accepted"
        ? "Mark as sent"
        : "Mark as not sent";
  return (
    <View style={ui.card}>
      <Text accessibilityRole="header" style={ui.label}>
        {message.deliveryState === "sending" ? "Still sending" : "Not sure this sent"}
      </Text>
      <Text style={ui.muted}>The draft stays locked so it can’t go out twice.</Text>
      <ErrorMessage message={model.error.value} />
      {model.notice.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {model.notice.value}
        </Text>
      ) : null}
      {open.map((row) => (
        <View key={row.id} style={{ gap: 8 }}>
          <Text style={ui.muted}>
            {sendAttemptLabel(row.state)}
            {row.startedAt === null
              ? " · time unknown"
              : ` · ${new Date(row.startedAt).toLocaleString()}`}
          </Text>
          {canManage && row.canReviewAccepted ? (
            <Button
              label="It was sent"
              kind="quiet"
              disabled={!model.canWrite.value}
              onPress={() => {
                model.requestReview(row, "accepted");
              }}
            />
          ) : null}
          {canManage && row.canReviewNotAccepted ? (
            <Button
              label="It wasn't sent"
              kind="quiet"
              disabled={!model.canWrite.value}
              onPress={() => {
                model.requestReview(row, "not_accepted");
              }}
            />
          ) : null}
        </View>
      ))}
      {canManage && stuck && !message.activeSendAttemptId ? (
        <Button
          label="Start review"
          kind="quiet"
          disabled={!model.canWrite.value}
          onPress={() => {
            model.requestAdoption();
          }}
        />
      ) : null}
      <Button
        label="Check again"
        kind="quiet"
        busy={model.status.value === "loading"}
        disabled={model.busy.value}
        onPress={() => void model.refresh()}
      />
      {review ? (
        <Sheet
          title={title}
          close={() => model.cancelReview()}
          closeDisabled={model.busy.value}
          error={model.error.value}
          footer={
            <Button
              label={title}
              busy={model.busy.value}
              disabled={!model.canWrite.value || !model.acknowledged.value}
              onPress={() => void model.confirm()}
            />
          }
        >
          <Text style={ui.body}>
            {review.kind === "adopt"
              ? "This only opens a review. Nothing is sent and the draft stays locked."
              : review.outcome === "accepted"
                ? "The message moves to Sent. Choose this only if your provider shows it went out."
                : "The draft unlocks so you can edit it. Sending again is up to you."}
          </Text>
          {review.kind === "review" ? (
            <Text selectable style={ui.muted}>
              {review.attempt.snapshot.subject || "No subject"}
              {"\n"}To: {review.attempt.snapshot.to || "None"}
              {review.attempt.snapshot.cc ? `\nCC: ${review.attempt.snapshot.cc}` : ""}
              {review.attempt.snapshot.bcc ? `\nBCC: ${review.attempt.snapshot.bcc}` : ""}
            </Text>
          ) : null}
          <Acknowledgement
            label={
              review.kind === "adopt"
                ? "I understand we still don't know if it sent."
                : "I checked, and this is right."
            }
            checked={model.acknowledged.value}
            disabled={model.busy.value}
            toggle={() => {
              model.acknowledged.value = !model.acknowledged.peek();
            }}
          />
        </Sheet>
      ) : null}
    </View>
  );
}
