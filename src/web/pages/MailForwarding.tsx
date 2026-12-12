import { DetailsConditions } from "../components/DetailsConditions.tsx";
import { RuleDetailsPreview } from "../components/RuleDetailsPreview.tsx";
import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { useRef } from "preact/hooks";
import type {
  ForwardConditions,
  ForwardDelivery,
  ForwardRule,
} from "../../core/contracts/mail-forwarding.ts";
import {
  forwardingReasonLabel,
  forwardingStateLabel,
  MailForwardingModel,
  invoiceComparisons,
  invoiceAmountLabel,
  invoiceConditionSummary,
  invoicePreviewReasonLabel,
} from "../../core/models/mail-forwarding.ts";
import type { InvoiceCondition } from "../../core/contracts/mail-extraction.ts";
import { Alert } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { ConfirmationDialog } from "../components/ConfirmationDialog.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { TextField } from "../components/TextField.tsx";
import { useServices } from "../services.ts";
import {
  canRetryForwardDelivery,
  canResolveForwardDelivery,
  canReviewForwardDelivery,
} from "../../core/mail-forwarding.ts";
import { Loading } from "../components/Loading.tsx";
import { forwardHandoff } from "../lib/forward-handoff.ts";
import { useRefreshOnReturn } from "../lib/use-refresh-on-return.ts";

export const forwardingConditions: {
  key: Exclude<keyof ForwardConditions, "details">;
  label: string;
}[] = [
  { key: "fromContains", label: "From contains" },
  { key: "toContains", label: "Recipient contains" },
  { key: "subjectContains", label: "Subject contains" },
  { key: "bodyContains", label: "Message body contains" },
];
const selectClass =
  "w-full rounded-control border border-line bg-surface px-3 py-2 text-sm text-ink";
/** A destination's state in plain words. */
const DESTINATION_STATES: Record<string, string> = {
  pending: "Waiting for confirmation",
  verified: "Confirmed and ready",
  disabled: "Turned off",
};
type Review =
  | { kind: "remove"; row: ForwardRule }
  | { kind: "resolve"; row: ForwardDelivery; outcome: "sent" | "not_sent" };
export function MailForwarding() {
  const { api, session, organizations } = useServices();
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
  const model = useModel(() => new MailForwardingModel(api, context, () => crypto.randomUUID()));
  const review = useSignal<Review | null>(null),
    acknowledged = useSignal(false);
  useSignalEffect(() => {
    void context.value;
    review.value = null;
    acknowledged.value = false;
  });
  const locked = useComputed(() => !model.canWrite.value);
  const refreshable = useComputed(
    () =>
      !model.busy.value &&
      model.status.value !== "loading" &&
      !model.previewUnconfirmed.value &&
      model.previewStatus.value !== "checking" &&
      model.previewStatus.value !== "loading-mail",
  );
  // A return reloads only an untouched page: a reload resets the rule editor,
  // and a stale or pending write waits for the explicit Refresh forwarding.
  useRefreshOnReturn(
    () => model.refresh({ quiet: true }),
    () => {
      const rule = model.rule.fields,
        conditions = rule.conditions.peek();
      return (
        refreshable.peek() &&
        !model.stale.peek() &&
        !model.pendingDestinationId.peek() &&
        !model.pendingRuleId.peek() &&
        !model.editingRule.peek() &&
        !model.destination.fields.address.peek() &&
        !rule.name.peek() &&
        rule.categoryId.peek() === null &&
        !model.invoiceEnabled.peek() &&
        Object.values(conditions).every((value) => !value) &&
        !review.peek()
      );
    },
  );
  // "Automate" on a category opens this page with `?category=<id>`; the new
  // rule starts with that category once, and only while the editor is empty.
  const presetCategory = useRef(new URLSearchParams(window.location.search).get("category"));
  // Edit on the Automations list opens this page with `?rule=<id>`.
  const presetRule = useRef(new URLSearchParams(window.location.search).get("rule"));
  useSignalEffect(() => {
    if (model.status.value !== "ready") return;
    const id = presetRule.current,
      found = id ? model.rules.peek().find((row) => row.id === id) : undefined;
    if (!found || model.editingRule.peek()) return;
    presetRule.current = null;
    model.editRule(found);
    requestAnimationFrame(() =>
      document.getElementById("new-rule")?.scrollIntoView({ block: "start" }),
    );
  });
  // "Set up forwarding" in the Automations editor hands over its conditions once.
  useSignalEffect(() => {
    if (model.status.value !== "ready") return;
    const handoff = forwardHandoff.value;
    if (!handoff || model.editingRule.peek()) return;
    forwardHandoff.value = null;
    const fields = model.rule.fields;
    if (handoff.name) fields.name.value = handoff.name;
    if (model.mailboxes.peek().some((box) => box.id === handoff.mailboxId))
      fields.mailboxId.value = handoff.mailboxId;
    if (
      model.destinations
        .peek()
        .some((row) => row.id === handoff.destinationId && row.state === "verified")
    )
      fields.destinationId.value = handoff.destinationId;
    fields.conditions.value = {
      ...fields.conditions.peek(),
      fromContains: handoff.fromContains,
      toContains: handoff.toContains,
      subjectContains: handoff.subjectContains,
      bodyContains: handoff.bodyContains,
    };
    requestAnimationFrame(() =>
      document.getElementById("new-rule")?.scrollIntoView({ block: "start" }),
    );
  });
  useSignalEffect(() => {
    // After load: loading resets the editor once categories arrive.
    if (model.status.value !== "ready") return;
    const id = presetCategory.current,
      found = id ? model.categories.peek().find((c) => c.id === id) : undefined;
    if (!found || model.editingRule.peek() || model.rule.fields.categoryId.peek() !== null) return;
    presetCategory.current = null;
    model.rule.fields.categoryId.value = found.id;
    if (!model.rule.fields.name.peek()) model.rule.fields.name.value = `Forward ${found.name}`;
    requestAnimationFrame(() =>
      document.getElementById("new-rule")?.scrollIntoView({ block: "start" }),
    );
  });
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
    <div class="flex min-w-0 flex-col gap-6">
      <p class="text-sm">
        <a class="text-accent underline" href="/app/automations">
          ← Automations
        </a>
      </p>
      <PageHeader
        title="Forwarding"
        description="Forward new mail to a confirmed address. The original stays in your inbox, and each rule also shows under Automations."
      />
      <Show when={() => !context.value}>
        <p role="status" class="text-sm text-muted">
          Forwarding isn't available for this account right now.
        </p>
      </Show>
      <Show when={context}>
        <details class="quiet-details">
          <summary>How forwarding works</summary>
          <p class="text-sm text-muted">
            Each address confirms by email before it gets any mail. Rules apply only to new mail;
            imports, drafts and existing mail are never forwarded. A sent copy can still be filtered
            by the other side.
          </p>
        </details>
        <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
        <Show when={model.notice}>
          {(message) => (
            <p role="status" class="text-sm">
              {message}
            </p>
          )}
        </Show>
        <Show when={() => model.stale.value || model.status.value === "error"}>
          <div>
            <Button
              variant="secondary"
              disabled={!refreshable.value}
              onClick={() => void model.refresh()}
            >
              Refresh forwarding
            </Button>
          </div>
        </Show>
        <Show when={() => model.status.value === "loading"}>
          <Loading label="Loading forwarding settings…" />
        </Show>
        <Card>
          <section aria-label="Forwarding destinations" class="flex flex-col gap-4">
            <h2 class="font-semibold">Confirmed destinations</h2>
            <form
              aria-label="Add forwarding destination"
              class="flex flex-col gap-3"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                void model.destination.submit();
              }}
            >
              <TextField
                label="Destination email"
                type="email"
                value={model.destination.fields.address}
                error={model.destination.errors.value.address}
                disabled={locked.value || Boolean(model.pendingDestinationId.value)}
                autoComplete="off"
              />
              <Button
                type="submit"
                disabled={locked.value}
                busy={model.destination.submitting.value}
              >
                {model.pendingDestinationId.value
                  ? "Retry unchanged destination request"
                  : "Request destination confirmation"}
              </Button>
            </form>
            <Show when={() => !model.destinations.value.length && model.status.value === "ready"}>
              <p class="text-sm text-muted">
                No destinations yet. Add an address and open its confirmation email.
              </p>
            </Show>
            <ul class="divide-y divide-line border-y border-line empty:hidden">
              <For each={model.destinations} getKey={(row) => row.id}>
                {(row) => (
                  <li class="flex flex-col items-start gap-2 py-3 text-sm">
                    <strong class="break-all">{row.address}</strong>
                    <p>
                      {DESTINATION_STATES[row.state] ?? row.state}
                      {row.verificationError ? " · The confirmation email wasn't sent" : ""}
                    </p>
                    <Show when={() => row.state !== "verified"}>
                      <p class="text-muted">
                        {row.state === "disabled"
                          ? "Re-enabling sends a new confirmation; forwarding resumes only after it is confirmed."
                          : "Request a new confirmation to use this address. Use the newest link."}{" "}
                        Each address gets at most 3 confirmation emails a day, 20 in total.
                      </p>
                      <Button
                        variant="secondary"
                        disabled={locked.value}
                        onClick={() => void model.resend(row)}
                        aria-label={
                          row.state === "disabled"
                            ? `Re-enable ${row.address} and send confirmation`
                            : `Resend confirmation to ${row.address}`
                        }
                      >
                        {row.state === "disabled"
                          ? "Re-enable and send confirmation"
                          : "Send a new confirmation"}
                      </Button>
                    </Show>
                    <Show when={() => row.state !== "disabled"}>
                      <Button
                        variant="ghost"
                        disabled={locked.value}
                        onClick={() => void model.disableDestination(row)}
                        aria-label={`Disable destination ${row.address}`}
                      >
                        Disable destination
                      </Button>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
            <Show when={model.destinationCursor}>
              <Button
                variant="secondary"
                disabled={locked.value}
                onClick={() => void model.more("destinations")}
              >
                Load more destinations
              </Button>
            </Show>
          </section>
        </Card>
        <Card>
          <section id="new-rule" aria-label="Forwarding rule editor" class="flex flex-col gap-4">
            <h2 class="font-semibold">{model.editingRule.value ? "Edit a rule" : "Add a rule"}</h2>
            <details class="quiet-details">
              <summary>How rules match</summary>
              <p class="text-sm text-muted">
                Filled text conditions must all match, ignoring case. Without text, category or
                extracted-fact conditions, the rule matches every future incoming message in the
                selected inbox. The recipient condition uses the actual incoming envelope address,
                including catch-all recipients.
              </p>
              <p class="text-sm text-muted">
                With a category, only a clear automatic match is forwarded. If the category is
                uncertain or cannot be determined, the message stays in your inbox and is not
                forwarded.
              </p>
            </details>
            <form
              aria-label="Forwarding rule"
              class="flex flex-col gap-3"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                void model.rule.submit();
              }}
            >
              <TextField
                label="Rule name"
                value={model.rule.fields.name}
                error={model.rule.errors.value.name}
                disabled={locked.value || Boolean(model.pendingRuleId.value)}
              />
              <label class="flex flex-col gap-1.5 text-sm font-medium">
                Source inbox
                <select
                  aria-label="Source inbox"
                  class="field-select w-full font-normal"
                  value={model.rule.fields.mailboxId.value}
                  disabled={locked.value || Boolean(model.pendingRuleId.value)}
                  onChange={(e) => (model.rule.fields.mailboxId.value = e.currentTarget.value)}
                >
                  <option value="">Choose an inbox</option>
                  <For each={model.mailboxes} getKey={(row) => row.id}>
                    {(row) => <option value={row.id}>{row.address}</option>}
                  </For>
                </select>
              </label>
              <label class="flex flex-col gap-1.5 text-sm font-medium">
                Forward to
                <select
                  aria-label="Forward to"
                  class="field-select w-full font-normal"
                  value={model.rule.fields.destinationId.value}
                  disabled={locked.value || Boolean(model.pendingRuleId.value)}
                  onChange={(e) => (model.rule.fields.destinationId.value = e.currentTarget.value)}
                >
                  <option value="">Choose a confirmed destination</option>
                  <For each={model.destinations} getKey={(row) => row.id}>
                    {(row) => (
                      <option value={row.id} disabled={row.state !== "verified"}>
                        {row.address} · {row.state}
                      </option>
                    )}
                  </For>
                </select>
              </label>
              <label class="flex flex-col gap-1.5 text-sm font-medium">
                Category
                <select
                  aria-label="Category"
                  class="field-select w-full font-normal"
                  value={model.rule.fields.categoryId.value ?? ""}
                  disabled={locked.value || Boolean(model.pendingRuleId.value)}
                  onChange={(e) =>
                    (model.rule.fields.categoryId.value = e.currentTarget.value || null)
                  }
                >
                  <option value="">Any category</option>
                  <For each={model.categories} getKey={(row) => row.id}>
                    {(row) => <option value={row.id}>{row.name}</option>}
                  </For>
                </select>
              </label>
              <div class="grid gap-3 sm:grid-cols-2">
                {forwardingConditions.map(({ key, label }) => (
                  <label key={key} class="flex flex-col gap-1.5 text-sm font-medium">
                    {label}
                    <input
                      aria-label={label}
                      class={selectClass}
                      value={model.rule.fields.conditions.value[key] ?? ""}
                      maxLength={
                        key === "bodyContains" ? 1000 : key === "subjectContains" ? 500 : 320
                      }
                      disabled={locked.value || Boolean(model.pendingRuleId.value)}
                      onInput={(e) => model.setCondition(key, e.currentTarget.value)}
                    />
                  </label>
                ))}
              </div>
              <DetailsConditions
                conditions={model.rule.fields.conditions}
                disabled={locked.value || Boolean(model.pendingRuleId.value)}
              />
              <fieldset class="flex flex-col gap-3 border-t border-line pt-4">
                <legend class="font-medium">Invoice total</legend>
                <label class="flex items-center gap-3 text-sm">
                  <input
                    type="checkbox"
                    checked={model.invoiceEnabled.value}
                    disabled={locked.value || Boolean(model.pendingRuleId.value)}
                    onChange={(e) => (model.invoiceEnabled.value = e.currentTarget.checked)}
                  />
                  Require an invoice total
                </label>
                <Show when={model.invoiceEnabled}>
                  <div class="grid gap-3 sm:grid-cols-3">
                    <label class="flex flex-col gap-1.5 text-sm font-medium">
                      Invoice comparison
                      <select
                        aria-label="Invoice comparison"
                        class="field-select w-full font-normal"
                        value={model.invoiceComparison.value}
                        disabled={locked.value || Boolean(model.pendingRuleId.value)}
                        onChange={(e) =>
                          (model.invoiceComparison.value = e.currentTarget
                            .value as InvoiceCondition["comparison"])
                        }
                      >
                        {invoiceComparisons.map((item) => (
                          <option key={item.value} value={item.value}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label class="flex flex-col gap-1.5 text-sm font-medium">
                      Invoice currency
                      <select
                        aria-label="Invoice currency"
                        class="field-select w-full font-normal"
                        value={model.invoiceCurrency.value}
                        disabled={locked.value || Boolean(model.pendingRuleId.value)}
                        onChange={(e) =>
                          (model.invoiceCurrency.value = e.currentTarget
                            .value as InvoiceCondition["currency"])
                        }
                      >
                        {["EUR", "USD", "GBP", "CHF"].map((currency) => (
                          <option key={currency} value={currency}>
                            {currency}
                          </option>
                        ))}
                      </select>
                    </label>
                    <TextField
                      label="Invoice amount"
                      value={model.invoiceAmount}
                      error={model.invoiceAmountError.value}
                      disabled={locked.value || Boolean(model.pendingRuleId.value)}
                      autoComplete="off"
                    />
                  </div>
                  <p class="text-sm text-muted">
                    Live matches are held for human review. Check the source and destination before
                    releasing a copy. No currency conversion is applied.
                  </p>
                </Show>
              </fieldset>
              <label class="flex items-center gap-3 text-sm">
                <input
                  type="checkbox"
                  checked={model.rule.fields.enabled.value}
                  disabled={locked.value || Boolean(model.pendingRuleId.value)}
                  onChange={(e) => (model.rule.fields.enabled.value = e.currentTarget.checked)}
                />
                Rule enabled
              </label>
              <Button
                type="submit"
                disabled={!model.canSaveRule.value}
                busy={model.rule.submitting.value}
              >
                {model.pendingRuleId.value
                  ? "Retry unchanged rule request"
                  : model.editingRule.value
                    ? "Save forwarding rule"
                    : "Create forwarding rule"}
              </Button>
              <Show when={model.editingRule}>
                <Button variant="ghost" disabled={locked.value} onClick={() => model.cancelEdit()}>
                  Cancel rule editing
                </Button>
              </Show>
            </form>
          </section>
        </Card>
        <section aria-label="Forwarding rules" class="flex flex-col gap-3">
          <h2 class="font-semibold">Saved rules</h2>
          <p class="text-sm text-muted">
            Disabling a rule or destination stops queued work when policy is checked. Copies already
            being sent may finish; accepted copies cannot be recalled.
          </p>
          <Show when={() => !model.rules.value.length && model.status.value === "ready"}>
            <p class="text-sm text-muted">No forwarding rules.</p>
          </Show>
          <ul class="divide-y divide-line rounded-control border border-line empty:hidden">
            <For each={model.rules} getKey={(row) => row.id}>
              {(row) => (
                <li class="flex flex-col items-start gap-3 p-4 text-sm">
                  <strong class="break-words">{row.name}</strong>
                  <p>
                    {row.enabled ? "Enabled" : "Disabled"} ·{" "}
                    {model.mailboxes.value.find((box) => box.id === row.mailboxId)?.address ??
                      "Source inbox"}{" "}
                    →{" "}
                    {model.destinations.value.find(
                      (destination) => destination.id === row.destinationId,
                    )?.address ?? "Destination unavailable"}
                  </p>
                  <p class="break-words text-muted">
                    {[
                      ...(row.categoryId
                        ? [
                            `Category: ${
                              model.categories.value.find((item) => item.id === row.categoryId)
                                ?.name ?? "Unavailable"
                            }`,
                          ]
                        : []),
                      ...(row.invoiceCondition
                        ? [invoiceConditionSummary(row.invoiceCondition)]
                        : []),
                      ...forwardingConditions
                        .filter(({ key }) => row.conditions[key])
                        .map(({ key, label }) => `${label}: ${row.conditions[key]}`),
                    ].join(" · ") || "All future incoming messages"}
                  </p>
                  <Show when={() => Boolean(row.conditions.details)}>
                    <RuleDetailsPreview key={`${row.id}:${row.revision}`} rule={row} />
                  </Show>
                  <Show when={() => Boolean(row.invoiceCondition)}>
                    <p class="text-muted">
                      Invoice matches require human review before a live copy can be released.
                    </p>
                  </Show>
                  <div class="flex flex-wrap gap-2">
                    <Show when={() => Boolean(row.invoiceCondition)}>
                      <Button
                        variant="secondary"
                        disabled={locked.value}
                        onClick={() => model.selectPreviewRule(row)}
                        aria-label={`Preview invoice rule ${row.name}`}
                        aria-expanded={model.previewRule.value?.id === row.id}
                        aria-controls="invoice-rule-preview"
                      >
                        Preview on a message
                      </Button>
                    </Show>
                    <Button
                      variant="secondary"
                      disabled={locked.value || Boolean(model.pendingRuleId.value)}
                      onClick={() => model.editRule(row)}
                      aria-label={`Edit rule ${row.name}`}
                    >
                      Edit
                    </Button>
                    <Show when={() => row.enabled}>
                      <Button
                        variant="ghost"
                        disabled={locked.value}
                        onClick={() => void model.disableRule(row)}
                        aria-label={`Disable rule ${row.name}`}
                      >
                        Disable rule
                      </Button>
                    </Show>
                    <Button
                      variant="danger"
                      disabled={locked.value}
                      onClick={() => {
                        review.value = { kind: "remove", row };
                        acknowledged.value = false;
                      }}
                      aria-label={`Remove rule ${row.name}`}
                    >
                      Remove
                    </Button>
                  </div>
                </li>
              )}
            </For>
          </ul>
          <Show when={model.ruleCursor}>
            <Button
              variant="secondary"
              disabled={locked.value}
              onClick={() => void model.more("rules")}
            >
              Load more rules
            </Button>
          </Show>
        </section>
        <Show when={model.previewRule}>
          {(savedRule) => (
            <section
              id="invoice-rule-preview"
              aria-label="Invoice rule preview"
              class="flex flex-col gap-4 border-t border-line pt-6"
            >
              <h2 class="font-semibold">Preview: {savedRule.name}</h2>
              <p class="text-sm">{invoiceConditionSummary(savedRule.invoiceCondition!)}</p>
              <p class="text-sm text-muted">
                Uses the saved rule and a message from its inbox. This preview sends no mail and
                changes no messages.
              </p>
              <Show when={model.previewError}>{(message) => <Alert>{message}</Alert>}</Show>
              <label class="flex flex-col gap-1.5 text-sm font-medium">
                Preview message
                <select
                  aria-label="Preview message"
                  class="field-select w-full font-normal"
                  value={model.previewMailId.value}
                  disabled={locked.value}
                  onChange={(e) => model.selectPreviewMail(e.currentTarget.value)}
                >
                  <option value="">Choose a message</option>
                  <For each={model.previewMailOptions} getKey={(row) => row.id}>
                    {(row) => (
                      <option value={row.id}>
                        {row.subject || "(No subject)"} — {row.from}
                      </option>
                    )}
                  </For>
                </select>
              </label>
              <Show when={() => model.previewStatus.value === "loading-mail"}>
                <Loading label="Loading messages…" />
              </Show>
              <Show
                when={() =>
                  model.previewStatus.value !== "loading-mail" &&
                  !model.previewMailOptions.value.length
                }
              >
                <p class="text-sm text-muted">
                  No messages loaded from this inbox. Refresh preview messages to try again.
                </p>
              </Show>
              <div class="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  disabled={locked.value}
                  onClick={() => void model.loadPreviewMail()}
                >
                  Refresh preview messages
                </Button>
                <Show when={model.previewMailCursor}>
                  <Button
                    variant="secondary"
                    disabled={locked.value}
                    onClick={() => void model.loadPreviewMail(true)}
                  >
                    Load more preview messages
                  </Button>
                </Show>
                <Button
                  disabled={!model.canPreviewStart.value}
                  onClick={() => void model.startPreview()}
                >
                  Run invoice preview
                </Button>
                <Show when={model.pendingPreviewAttempt}>
                  <Button
                    variant="secondary"
                    disabled={!model.canPreviewCheck.value}
                    onClick={() => void model.checkPreview()}
                  >
                    Check preview result
                  </Button>
                </Show>
                <Show when={() => model.previewUnconfirmed.value || model.previewNeedsResume.value}>
                  <Button
                    variant="secondary"
                    disabled={!model.canPreviewRetry.value}
                    onClick={() => void model.retryPreview()}
                  >
                    {model.previewNeedsResume.value ? "Resume preview" : "Retry unchanged preview"}
                  </Button>
                </Show>
                <Button
                  variant="ghost"
                  disabled={
                    model.previewUnconfirmed.value || model.previewStatus.value === "checking"
                  }
                  onClick={() => model.closePreview()}
                >
                  Close preview
                </Button>
              </div>
              <Show when={() => model.previewStatus.value === "checking"}>
                <Loading label="Checking the saved rule and message…" />
              </Show>
              <Show when={model.previewUnconfirmed}>
                <p role="status" class="text-sm text-muted">
                  The preview request was not confirmed. Check its result before retrying the
                  unchanged message and rule.
                </p>
              </Show>
              <Show when={model.previewResult}>
                {(result) => (
                  <div class="flex flex-col gap-3 text-sm" role="status">
                    <strong>
                      {result.state === "pending" || result.state === "processing"
                        ? "Preview pending"
                        : result.outcome === "match"
                          ? "Matches — human review required"
                          : result.outcome === "no_match"
                            ? "Does not match"
                            : "No reliable comparison"}
                    </strong>
                    <Show when={() => Boolean(result.reason)}>
                      <p class="text-muted">{invoicePreviewReasonLabel(result.reason)}</p>
                    </Show>
                    <Show when={() => result.evidence !== null}>
                      <p>
                        Extracted total: {result.evidence?.facts.currency}{" "}
                        {result.evidence && invoiceAmountLabel(result.evidence.facts.amountMinor)}
                      </p>
                      <blockquote class="whitespace-pre-wrap break-words border-l border-line pl-3">
                        {result.evidence?.facts.context.text}
                      </blockquote>
                      <p class="text-muted">
                        Amount quote: {result.evidence?.facts.amountLiteral.text} · Currency quote:{" "}
                        {result.evidence?.facts.currencyLiteral.text}
                      </p>
                    </Show>
                    <p class="text-muted">
                      Review the source message. A preview match does not release a forwarding copy.
                    </p>
                    <a
                      class="text-accent underline"
                      href={`/app?mail=${encodeURIComponent(result.mailId)}`}
                    >
                      Open preview source message
                    </a>
                  </div>
                )}
              </Show>
            </section>
          )}
        </Show>
        <section aria-label="Forwarding delivery journal" class="flex flex-col gap-3">
          <h2 class="font-semibold">Forwarded copies</h2>
          <p class="text-sm text-muted">
            New copies are held because the sender cannot be verified yet. Open the message, then
            release or discard the copy. Accepted by provider records provider acceptance only.
            Unknown acceptance must be checked with the provider or recipient before recording an
            outcome; it is never retried blindly.
          </p>
          <Show when={() => !model.deliveries.value.length && model.status.value === "ready"}>
            <p class="text-sm text-muted">No forwarding delivery records.</p>
          </Show>
          <ul class="divide-y divide-line rounded-control border border-line empty:hidden">
            <For each={model.deliveries} getKey={(row) => row.id}>
              {(row) => (
                <li class="flex flex-col items-start gap-2 p-4 text-sm">
                  <strong class="break-all">{row.addressSnapshot}</strong>
                  <p>
                    {forwardingStateLabel(row.state)} · Attempts: {row.attempts}
                  </p>
                  <Show when={() => Boolean(row.reason)}>
                    <p class="break-words text-muted">
                      Reason: {forwardingReasonLabel(row.reason!)}
                    </p>
                  </Show>
                  <Show when={() => row.spamBlocked}>
                    <p class="text-muted">
                      Further automatic attempts are blocked. An already-submitted copy may still be
                      accepted; recorded acceptance remains unchanged.
                    </p>
                  </Show>
                  <Show when={() => Boolean(row.mailId)}>
                    <a
                      class="text-accent underline"
                      href={`/app?mail=${encodeURIComponent(row.mailId!)}`}
                    >
                      Open retained message
                    </a>
                  </Show>
                  <Show when={() => canReviewForwardDelivery(row)}>
                    <div class="flex flex-wrap gap-2">
                      <Button
                        variant="secondary"
                        disabled={locked.value}
                        onClick={() => void model.review(row, "release")}
                        aria-label={`Release copy ${row.id}`}
                      >
                        Release copy
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={locked.value}
                        onClick={() => void model.review(row, "discard")}
                        aria-label={`Discard copy ${row.id}`}
                      >
                        Discard copy
                      </Button>
                    </div>
                  </Show>
                  <Show when={() => canRetryForwardDelivery(row)}>
                    <Button
                      variant="secondary"
                      disabled={locked.value}
                      onClick={() => void model.retry(row)}
                      aria-label={`Request safe retry ${row.id}`}
                    >
                      Request safe retry
                    </Button>
                  </Show>
                  <Show when={() => canResolveForwardDelivery(row)}>
                    <div class="flex flex-wrap gap-2">
                      <Button
                        variant="secondary"
                        disabled={locked.value}
                        onClick={() => {
                          review.value = { kind: "resolve", row, outcome: "sent" };
                          acknowledged.value = false;
                        }}
                        aria-label={`Review accepted ${row.id}`}
                      >
                        Review provider acceptance
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={locked.value}
                        onClick={() => {
                          review.value = { kind: "resolve", row, outcome: "not_sent" };
                          acknowledged.value = false;
                        }}
                        aria-label={`Review not accepted ${row.id}`}
                      >
                        Review non-acceptance
                      </Button>
                    </div>
                  </Show>
                </li>
              )}
            </For>
          </ul>
          <Show when={model.deliveryCursor}>
            <Button
              variant="secondary"
              disabled={locked.value}
              onClick={() => void model.more("deliveries")}
            >
              Load more deliveries
            </Button>
          </Show>
        </section>
        <Show when={review}>
          {(action) => (
            <ConfirmationDialog
              title={
                action.kind === "remove"
                  ? "Remove forwarding rule?"
                  : "Record externally checked acceptance?"
              }
              confirmLabel={
                action.kind === "remove"
                  ? "Remove forwarding rule"
                  : action.outcome === "sent"
                    ? "Record accepted by provider"
                    : "Record not accepted"
              }
              confirm={() => void confirm()}
              cancel={() => (review.value = null)}
              busy={model.busy.value}
              disabled={locked.value || (action.kind === "resolve" && !acknowledged.value)}
              error={model.error.value}
            >
              <p class="break-words">
                {action.kind === "remove" ? action.row.name : action.row.addressSnapshot}
              </p>
              <p class="text-muted">
                {action.kind === "remove"
                  ? "Queued copies will stop when policy is checked. Retained inbox messages and delivery history stay available."
                  : action.row.spamBlocked
                    ? "Check the provider receipt or ask the recipient before recording this outcome. This spam-blocked record stays stopped after review."
                    : "Check the provider receipt or ask the recipient before recording this outcome. Recording non-acceptance can permit a new copy; an incorrect decision can send a duplicate."}
              </p>
              <Show when={() => action.kind === "resolve"}>
                <label class="flex items-start gap-3 text-sm">
                  <input
                    type="checkbox"
                    checked={acknowledged.value}
                    onChange={(e) => (acknowledged.value = e.currentTarget.checked)}
                  />
                  {action.kind === "resolve" && action.row.spamBlocked
                    ? "I checked acceptance externally and understand this record stays stopped."
                    : "I checked acceptance externally and understand the duplicate risk."}
                </label>
              </Show>
            </ConfirmationDialog>
          )}
        </Show>
      </Show>
    </div>
  );
}
