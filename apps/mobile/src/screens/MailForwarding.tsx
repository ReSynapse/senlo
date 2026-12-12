import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { uuid } from "expo-modules-core";
import {
  MailForwardingModel,
  forwardingReasonLabel,
  forwardingStateLabel,
  invoiceComparisons,
  invoiceAmountLabel,
  invoiceConditionSummary,
  invoicePreviewReasonLabel,
} from "../../../../src/core/models/mail-forwarding.ts";
import {
  canRetryForwardDelivery,
  canReviewForwardDelivery,
  canResolveForwardDelivery,
} from "../../../../src/core/mail-forwarding.ts";
import type {
  ForwardConditions,
  ForwardRule,
  ForwardDelivery,
} from "../../../../src/core/contracts/mail-forwarding.ts";
import { api, organizations, session } from "../services";
import { Button, ErrorMessage, Field, Sheet } from "../components";
import { ConfirmDialog, LoadingLine, Pill } from "../calm";
import { usePressed } from "../pressed";
import { Disclosure, ToggleRow } from "../settings/filters/controls";
import { useTheme } from "../styles";

const conditions: { key: Exclude<keyof ForwardConditions, "details">; label: string }[] = [
  { key: "fromContains", label: "From contains" },
  { key: "toContains", label: "Recipient contains" },
  { key: "subjectContains", label: "Subject contains" },
  { key: "bodyContains", label: "Message body contains" },
];
type Review =
  | { kind: "remove"; row: ForwardRule }
  | { kind: "resolve"; row: ForwardDelivery; outcome: "sent" | "not_sent" };
export function MailForwardingSheet({
  close,
  openMail,
}: {
  close: () => void;
  openMail: (id: string) => void;
}) {
  useSignals();
  const { ui, colors } = useTheme();
  const pressed = usePressed();
  // Sections and rows sit on the sheet, divided by hairlines: no cards inside it.
  const section = { gap: 10, paddingTop: 16, borderTopWidth: 1, borderColor: colors.line } as const;
  const rowStyle = {
    gap: 8,
    paddingVertical: 12,
    borderTopWidth: 1,
    borderColor: colors.line,
  } as const;
  const context = useComputed(() => {
    const user = session.user.value,
      org = organizations.activeId.value,
      role = organizations.myRole.value,
      signedIn = session.status.value === "signed-in",
      pending = session.pending.value,
      ready = organizations.status.value === "ready",
      switching = organizations.switching.value,
      canManage = organizations.canManage.value;
    return user && org && signedIn && !pending && ready && !switching && canManage
      ? `${user.id}:${org}:${role}`
      : null;
  });
  const model = useModel(() => new MailForwardingModel(api, context, uuid.v4));
  const review = useSignal<Review | null>(null),
    acknowledged = useSignal(false);
  useSignalEffect(() => {
    void context.value;
    review.value = null;
    acknowledged.value = false;
  });
  const locked = !model.canWrite.value;
  const working = model.busy.value;
  /** Runs a shared-busy action so only its own button spins. */
  const act = (name: string, action: () => Promise<unknown>) => void pressed.press(name, action);
  async function confirm() {
    const action = review.peek(),
      key = context.peek();
    if (!action || (action.kind === "resolve" && !acknowledged.peek())) return;
    const ok =
      action.kind === "remove"
        ? await model.removeRule(action.row)
        : await model.resolve(action.row, action.outcome);
    if (ok && key === context.peek() && review.peek() === action) review.value = null;
  }
  return (
    <Sheet fullHeight title="Forwarding" close={close} closeDisabled={model.busy.value}>
      {!context.value ? (
        <Text style={ui.muted}>Forwarding opens once your account is ready.</Text>
      ) : (
        <>
          <Text style={ui.muted}>
            Forward new mail to a confirmed address. The original stays in your inbox, and each rule
            also shows under Automations.
          </Text>
          <Disclosure label="How forwarding works">
            <Text style={ui.muted}>
              Each address confirms by email first. Rules apply only to new incoming mail; imports,
              drafts and existing mail are never forwarded. Accepted by the provider does not mean
              it reached the inbox.
            </Text>
          </Disclosure>
          <ErrorMessage message={model.error.value} />
          {model.notice.value ? (
            <Text accessibilityLiveRegion="polite" style={ui.muted}>
              {model.notice.value}
            </Text>
          ) : null}
          <Button
            label="Refresh forwarding"
            kind="quiet"
            busy={pressed.busy("refresh", working)}
            disabled={
              model.status.value === "loading" ||
              model.previewUnconfirmed.value ||
              model.previewStatus.value === "checking" ||
              model.previewStatus.value === "loading-mail"
            }
            onPress={() => act("refresh", () => model.refresh())}
          />
          <View style={section}>
            <Text accessibilityRole="header" style={ui.heading}>
              Confirmed destinations
            </Text>
            <Field
              label="Destination email"
              value={model.destination.fields.address.value}
              onChangeText={(text) => (model.destination.fields.address.value = text)}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={320}
              editable={!locked && !model.pendingDestinationId.value}
              error={model.destination.errors.value.address}
            />
            <Button
              label={
                model.pendingDestinationId.value
                  ? "Retry unchanged destination request"
                  : "Request destination confirmation"
              }
              busy={model.destination.submitting.value}
              disabled={locked}
              onPress={() => void model.destination.submit()}
            />
            {!model.destinations.value.length ? (
              <Text style={ui.muted}>No destinations loaded.</Text>
            ) : null}
            {model.destinations.value.map((row) => (
              <View key={row.id} style={rowStyle}>
                <Text selectable style={ui.body}>
                  {row.address}
                </Text>
                <Text style={ui.muted}>
                  State: {row.state}
                  {row.verificationError ? " · Confirmation email could not be sent" : ""}
                </Text>
                <View style={ui.wrap}>
                  {row.state !== "verified" ? (
                    <Button
                      label="Resend confirmation"
                      accessibilityLabel={`Resend confirmation to ${row.address}`}
                      kind="quiet"
                      busy={pressed.busy(`resend:${row.id}`, working)}
                      disabled={locked}
                      onPress={() => act(`resend:${row.id}`, () => model.resend(row))}
                    />
                  ) : null}
                  {row.state !== "disabled" ? (
                    <Button
                      label="Disable"
                      accessibilityLabel={`Disable destination ${row.address}`}
                      kind="quiet"
                      busy={pressed.busy(`disable:${row.id}`, working)}
                      disabled={locked}
                      onPress={() => act(`disable:${row.id}`, () => model.disableDestination(row))}
                    />
                  ) : null}
                </View>
              </View>
            ))}
            {model.destinationCursor.value ? (
              <Button
                label="Load more destinations"
                kind="quiet"
                busy={pressed.busy("more:destinations", working)}
                disabled={locked}
                onPress={() => act("more:destinations", () => model.more("destinations"))}
              />
            ) : null}
          </View>
          <View style={section}>
            <Text accessibilityRole="header" style={ui.heading}>
              {model.editingRule.value ? "Edit a rule" : "Add a rule"}
            </Text>
            <Disclosure label="How rules match">
              <Text style={ui.muted}>
                Filled text conditions must all match, ignoring case. Without text, category or
                invoice conditions, the rule matches every new incoming message. Recipient uses the
                address the mail arrived at, including catch-all recipients.
              </Text>
              <Text style={ui.muted}>
                With a category, only a clear automatic match is forwarded. If the category is
                uncertain or cannot be determined, the message stays in your inbox and is not
                forwarded.
              </Text>
            </Disclosure>
            <Field
              label="Rule name"
              value={model.rule.fields.name.value}
              onChangeText={(text) => (model.rule.fields.name.value = text)}
              maxLength={100}
              editable={!locked && !model.pendingRuleId.value}
              error={model.rule.errors.value.name}
            />
            <Text style={ui.label}>Source inbox</Text>
            <View accessibilityRole="radiogroup" accessibilityLabel="Source inbox" style={ui.wrap}>
              {model.mailboxes.value.map((box) => (
                <Pill
                  key={box.id}
                  label={box.address}
                  selected={model.rule.fields.mailboxId.value === box.id}
                  disabled={locked || Boolean(model.pendingRuleId.value)}
                  onPress={() => (model.rule.fields.mailboxId.value = box.id)}
                />
              ))}
            </View>
            <Text style={ui.label}>Forward to</Text>
            <View accessibilityRole="radiogroup" accessibilityLabel="Forward to" style={ui.wrap}>
              {model.destinations.value.map((row) => (
                <Pill
                  key={row.id}
                  label={row.state === "verified" ? row.address : `${row.address} · ${row.state}`}
                  selected={model.rule.fields.destinationId.value === row.id}
                  disabled={
                    locked || Boolean(model.pendingRuleId.value) || row.state !== "verified"
                  }
                  onPress={() => (model.rule.fields.destinationId.value = row.id)}
                />
              ))}
            </View>
            <Text style={ui.label}>Category</Text>
            <View accessibilityRole="radiogroup" accessibilityLabel="Category" style={ui.wrap}>
              {[{ id: null, name: "Any category" }, ...model.categories.value].map((row) => (
                <Pill
                  key={row.id ?? "any"}
                  label={row.name}
                  selected={model.rule.fields.categoryId.value === row.id}
                  disabled={locked || Boolean(model.pendingRuleId.value)}
                  onPress={() => (model.rule.fields.categoryId.value = row.id)}
                />
              ))}
            </View>
            {conditions.map(({ key, label }) => (
              <Field
                key={key}
                label={label}
                value={model.rule.fields.conditions.value[key] ?? ""}
                onChangeText={(text) => model.setCondition(key, text)}
                maxLength={key === "bodyContains" ? 1000 : key === "subjectContains" ? 500 : 320}
                editable={!locked && !model.pendingRuleId.value}
                autoCapitalize="none"
                autoCorrect={false}
              />
            ))}
            <ToggleRow
              label="Require an invoice total"
              value={model.invoiceEnabled.value}
              disabled={locked || Boolean(model.pendingRuleId.value)}
              onChange={(value) => (model.invoiceEnabled.value = value)}
            />
            {model.invoiceEnabled.value ? (
              <>
                <Text style={ui.label}>Invoice comparison</Text>
                <View
                  accessibilityRole="radiogroup"
                  accessibilityLabel="Invoice comparison"
                  style={ui.wrap}
                >
                  {invoiceComparisons.map((item) => (
                    <Pill
                      key={item.value}
                      label={item.label}
                      selected={model.invoiceComparison.value === item.value}
                      disabled={locked || Boolean(model.pendingRuleId.value)}
                      onPress={() => (model.invoiceComparison.value = item.value)}
                    />
                  ))}
                </View>
                <Text style={ui.label}>Invoice currency</Text>
                <View
                  accessibilityRole="radiogroup"
                  accessibilityLabel="Invoice currency"
                  style={ui.wrap}
                >
                  {(["EUR", "USD", "GBP", "CHF"] as const).map((currency) => (
                    <Pill
                      key={currency}
                      label={currency}
                      selected={model.invoiceCurrency.value === currency}
                      disabled={locked || Boolean(model.pendingRuleId.value)}
                      onPress={() => (model.invoiceCurrency.value = currency)}
                    />
                  ))}
                </View>
                <Field
                  label="Invoice amount"
                  value={model.invoiceAmount.value}
                  onChangeText={(value) => (model.invoiceAmount.value = value)}
                  error={model.invoiceAmountError.value}
                  keyboardType="decimal-pad"
                  autoCorrect={false}
                  autoCapitalize="none"
                  maxLength={32}
                  editable={!locked && !model.pendingRuleId.value}
                />
                <Text style={ui.muted}>
                  Live matches are held for human review. Check the source and destination before
                  releasing a copy. No currency conversion is applied.
                </Text>
              </>
            ) : null}
            <ToggleRow
              label="Rule on"
              value={model.rule.fields.enabled.value}
              disabled={locked || Boolean(model.pendingRuleId.value)}
              onChange={(value) => (model.rule.fields.enabled.value = value)}
            />
            <Button
              label={
                model.pendingRuleId.value
                  ? "Retry unchanged rule request"
                  : model.editingRule.value
                    ? "Save forwarding rule"
                    : "Create forwarding rule"
              }
              busy={model.rule.submitting.value}
              disabled={!model.canSaveRule.value}
              onPress={() => void model.rule.submit()}
            />
            {model.editingRule.value ? (
              <Button
                label="Cancel rule editing"
                kind="quiet"
                disabled={locked}
                onPress={() => model.cancelEdit()}
              />
            ) : null}
          </View>
          <View style={section}>
            <Text accessibilityRole="header" style={ui.heading}>
              Saved rules
            </Text>
            <Text style={ui.muted}>
              Turning a rule off stops new copies. Copies already on their way may still arrive.
            </Text>
          </View>
          {model.rules.value.map((row) => (
            <View key={row.id} style={rowStyle}>
              <Text style={ui.body}>
                {row.name} · {row.enabled ? "Enabled" : "Disabled"}
              </Text>
              <Text style={ui.muted}>
                {[
                  ...(row.categoryId
                    ? [
                        `Category: ${
                          model.categories.value.find((item) => item.id === row.categoryId)?.name ??
                          "Unavailable"
                        }`,
                      ]
                    : []),
                  ...(row.invoiceCondition ? [invoiceConditionSummary(row.invoiceCondition)] : []),
                  ...conditions
                    .filter(({ key }) => row.conditions[key])
                    .map(({ key, label }) => `${label}: ${row.conditions[key]}`),
                ].join(" · ") || "All future incoming messages"}
              </Text>
              {row.invoiceCondition ? (
                <>
                  <Text style={ui.muted}>
                    Invoice matches require human review before a live copy can be released.
                  </Text>
                  <Button
                    label="Preview"
                    accessibilityLabel={`Preview invoice rule ${row.name}`}
                    kind="quiet"
                    disabled={locked}
                    selected={model.previewRule.value?.id === row.id}
                    onPress={() => model.selectPreviewRule(row)}
                  />
                </>
              ) : null}
              <View style={ui.wrap}>
                <Button
                  label="Edit"
                  accessibilityLabel={`Edit rule ${row.name}`}
                  kind="quiet"
                  disabled={locked || Boolean(model.pendingRuleId.value)}
                  onPress={() => model.editRule(row)}
                />
                {row.enabled ? (
                  <Button
                    label="Turn off"
                    accessibilityLabel={`Turn off rule ${row.name}`}
                    kind="quiet"
                    busy={pressed.busy(`off:${row.id}`, working)}
                    disabled={locked}
                    onPress={() => act(`off:${row.id}`, () => model.disableRule(row))}
                  />
                ) : null}
                <Button
                  label="Remove"
                  accessibilityLabel={`Remove rule ${row.name}`}
                  kind="danger"
                  disabled={locked}
                  onPress={() => {
                    review.value = { kind: "remove", row };
                    acknowledged.value = false;
                  }}
                />
              </View>
            </View>
          ))}
          {model.ruleCursor.value ? (
            <Button
              label="Load more rules"
              kind="quiet"
              busy={pressed.busy("more:rules", working)}
              disabled={locked}
              onPress={() => act("more:rules", () => model.more("rules"))}
            />
          ) : null}
          {model.previewRule.value ? (
            <View style={section}>
              <Text accessibilityRole="header" style={ui.heading}>
                Preview: {model.previewRule.value.name}
              </Text>
              <Text style={ui.body}>
                {invoiceConditionSummary(model.previewRule.value.invoiceCondition!)}
              </Text>
              <Text style={ui.muted}>
                Uses the saved rule and a message from its inbox. This preview sends no mail and
                changes no messages.
              </Text>
              <ErrorMessage message={model.previewError.value} />
              <Text style={ui.label}>Preview message</Text>
              {model.previewMailOptions.value.map((message) => (
                <Button
                  key={message.id}
                  label={`${message.subject || "(No subject)"} — ${message.from}`}
                  kind="quiet"
                  selected={model.previewMailId.value === message.id}
                  disabled={locked}
                  onPress={() => model.selectPreviewMail(message.id)}
                />
              ))}
              {model.previewStatus.value === "loading-mail" ? (
                <LoadingLine label="Loading messages" />
              ) : null}
              {model.previewStatus.value !== "loading-mail" &&
              !model.previewMailOptions.value.length ? (
                <Text style={ui.muted}>
                  No messages loaded from this inbox. Refresh messages to try again.
                </Text>
              ) : null}
              <Button
                label="Refresh preview messages"
                kind="quiet"
                disabled={locked}
                onPress={() => void model.loadPreviewMail()}
              />
              {model.previewMailCursor.value ? (
                <Button
                  label="Load more preview messages"
                  kind="quiet"
                  disabled={locked}
                  onPress={() => void model.loadPreviewMail(true)}
                />
              ) : null}
              <Button
                label="Run invoice preview"
                busy={model.previewStatus.value === "checking"}
                disabled={!model.canPreviewStart.value}
                onPress={() => void model.startPreview()}
              />
              {model.pendingPreviewAttempt.value ? (
                <Button
                  label="Check preview result"
                  kind="quiet"
                  disabled={!model.canPreviewCheck.value}
                  onPress={() => void model.checkPreview()}
                />
              ) : null}
              {model.previewUnconfirmed.value ? (
                <>
                  <Text accessibilityLiveRegion="polite" style={ui.muted}>
                    The preview request was not confirmed. Check its result before retrying the
                    unchanged message and rule.
                  </Text>
                  <Button
                    label="Retry unchanged preview"
                    kind="quiet"
                    disabled={!model.canPreviewRetry.value}
                    onPress={() => void model.retryPreview()}
                  />
                </>
              ) : null}
              {model.previewNeedsResume.value ? (
                <Button
                  label="Resume preview"
                  kind="quiet"
                  disabled={!model.canPreviewRetry.value}
                  onPress={() => void model.retryPreview()}
                />
              ) : null}
              {model.previewStatus.value === "checking" ? (
                <LoadingLine label="Checking the saved rule and message" />
              ) : null}
              {model.previewResult.value ? (
                <>
                  <Text accessibilityLiveRegion="polite" style={ui.body}>
                    {model.previewResult.value.state === "pending" ||
                    model.previewResult.value.state === "processing"
                      ? "Preview pending"
                      : model.previewResult.value.outcome === "match"
                        ? "Matches — human review required"
                        : model.previewResult.value.outcome === "no_match"
                          ? "Does not match"
                          : "No reliable comparison"}
                  </Text>
                  {model.previewResult.value.reason ? (
                    <Text style={ui.muted}>
                      {invoicePreviewReasonLabel(model.previewResult.value.reason)}
                    </Text>
                  ) : null}
                  {model.previewResult.value.evidence ? (
                    <>
                      <Text style={ui.body}>
                        Extracted total: {model.previewResult.value.evidence.facts.currency}{" "}
                        {invoiceAmountLabel(model.previewResult.value.evidence.facts.amountMinor)}
                      </Text>
                      <Text selectable style={ui.body}>
                        {model.previewResult.value.evidence.facts.context.text}
                      </Text>
                      <Text selectable style={ui.muted}>
                        Amount quote: {model.previewResult.value.evidence.facts.amountLiteral.text}{" "}
                        · Currency quote:{" "}
                        {model.previewResult.value.evidence.facts.currencyLiteral.text}
                      </Text>
                    </>
                  ) : null}
                  <Text style={ui.muted}>
                    Review the source message. A preview match does not release a forwarding copy.
                  </Text>
                  <Button
                    label="Open preview source message"
                    kind="quiet"
                    onPress={() => openMail(model.previewResult.peek()!.mailId)}
                  />
                </>
              ) : null}
              <Button
                label="Close preview"
                kind="quiet"
                disabled={
                  model.previewUnconfirmed.value || model.previewStatus.value === "checking"
                }
                onPress={() => model.closePreview()}
              />
            </View>
          ) : null}
          <View style={section}>
            <Text accessibilityRole="header" style={ui.heading}>
              Deliveries
            </Text>
            <Text style={ui.muted}>
              New copies wait until the sender can be verified. Open the message, then release or
              discard the copy. When it's unclear whether a copy arrived, check with the provider or
              recipient before recording what happened; it is never retried on its own.
            </Text>
          </View>
          {model.deliveries.value.map((row) => (
            <View key={row.id} style={rowStyle}>
              <Text selectable style={ui.body}>
                {row.addressSnapshot}
              </Text>
              <Text style={ui.body}>
                {forwardingStateLabel(row.state)} · Attempts: {row.attempts}
              </Text>
              {row.reason ? (
                <Text style={ui.muted}>Reason: {forwardingReasonLabel(row.reason)}</Text>
              ) : null}
              {row.spamBlocked ? (
                <Text style={ui.muted}>
                  Further automatic attempts are blocked. An already-submitted copy may still be
                  accepted; recorded acceptance remains unchanged.
                </Text>
              ) : null}
              {row.mailId ? (
                <Button
                  label="Open retained message"
                  kind="quiet"
                  disabled={locked}
                  onPress={() => openMail(row.mailId!)}
                />
              ) : null}
              {canReviewForwardDelivery(row) ? (
                <View style={ui.wrap}>
                  <Button
                    label="Release"
                    accessibilityLabel={`Release copy to ${row.addressSnapshot}`}
                    kind="quiet"
                    busy={pressed.busy(`release:${row.id}`, working)}
                    disabled={locked}
                    onPress={() => act(`release:${row.id}`, () => model.review(row, "release"))}
                  />
                  <Button
                    label="Discard"
                    accessibilityLabel={`Discard copy to ${row.addressSnapshot}`}
                    kind="quiet"
                    busy={pressed.busy(`discard:${row.id}`, working)}
                    disabled={locked}
                    onPress={() => act(`discard:${row.id}`, () => model.review(row, "discard"))}
                  />
                </View>
              ) : null}
              {canRetryForwardDelivery(row) ? (
                <Button
                  label="Retry safely"
                  accessibilityLabel={`Retry copy to ${row.addressSnapshot} safely`}
                  kind="quiet"
                  busy={pressed.busy(`retry:${row.id}`, working)}
                  disabled={locked}
                  onPress={() => act(`retry:${row.id}`, () => model.retry(row))}
                />
              ) : null}
              {canResolveForwardDelivery(row) ? (
                <>
                  <Button
                    label="Review accepted"
                    accessibilityLabel={`Review accepted copy to ${row.addressSnapshot}`}
                    kind="quiet"
                    disabled={locked}
                    onPress={() => {
                      review.value = { kind: "resolve", row, outcome: "sent" };
                      acknowledged.value = false;
                    }}
                  />
                  <Button
                    label="Review not accepted"
                    accessibilityLabel={`Review not accepted copy to ${row.addressSnapshot}`}
                    kind="quiet"
                    disabled={locked}
                    onPress={() => {
                      review.value = { kind: "resolve", row, outcome: "not_sent" };
                      acknowledged.value = false;
                    }}
                  />
                </>
              ) : null}
            </View>
          ))}
          {model.deliveryCursor.value ? (
            <Button
              label="Load more deliveries"
              kind="quiet"
              busy={pressed.busy("more:deliveries", working)}
              disabled={locked}
              onPress={() => act("more:deliveries", () => model.more("deliveries"))}
            />
          ) : null}
          {review.value?.kind === "remove" ? (
            <ConfirmDialog
              title="Remove forwarding rule?"
              body={`${review.value.row.name}: new mail stops being forwarded this way. Inbox copies and delivery history stay.`}
              confirmLabel="Remove rule"
              cancelLabel="Keep rule"
              danger
              busy={working}
              error={model.error.value}
              onConfirm={() => void confirm()}
              onCancel={() => (review.value = null)}
            />
          ) : review.value ? (
            <Sheet
              title="Record what happened?"
              close={() => (review.value = null)}
              closeDisabled={working}
              footer={
                <View style={ui.wrap}>
                  <Button
                    label="Keep unchanged"
                    kind="quiet"
                    disabled={working}
                    onPress={() => (review.value = null)}
                  />
                  <Button
                    label={
                      review.value.outcome === "sent"
                        ? "Record accepted by provider"
                        : "Record not accepted"
                    }
                    busy={working}
                    disabled={locked || !acknowledged.value}
                    onPress={() => void confirm()}
                  />
                </View>
              }
            >
              <Text style={ui.body}>{review.value.row.addressSnapshot}</Text>
              <Text style={ui.muted}>
                {review.value.row.spamBlocked
                  ? "Check the provider receipt or ask the recipient first. This blocked record stays stopped after review."
                  : "Check the provider receipt or ask the recipient first. Recording not accepted may let a new copy go out; a wrong choice can send a duplicate."}
              </Text>
              <ToggleRow
                label={
                  review.value.row.spamBlocked
                    ? "I checked, and this record stays stopped"
                    : "I checked, and I understand it may send a duplicate"
                }
                value={acknowledged.value}
                onChange={(value) => (acknowledged.value = value)}
              />
              <ErrorMessage message={model.error.value} />
            </Sheet>
          ) : null}
        </>
      )}
    </Sheet>
  );
}
