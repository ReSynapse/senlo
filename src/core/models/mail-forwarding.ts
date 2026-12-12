import {
  batch,
  computed,
  createModel,
  effect,
  signal,
  type ReadonlySignal,
} from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import {
  listCategories,
  listMail,
  listMailboxes,
  type Category,
  type Mailbox,
} from "../contracts/mail.ts";
import * as c from "../contracts/mail-forwarding.ts";
import {
  getInvoicePreview,
  requestInvoicePreview,
  type InvoicePreview,
} from "../contracts/mail-extraction-preview.ts";
import { invoiceConditionSchema, type InvoiceCondition } from "../contracts/mail-extraction.ts";
import { parseInvoiceAmountMinor } from "../mail-extraction.ts";
import { createForm } from "./form.ts";
import {
  canRetryForwardDelivery,
  canResolveForwardDelivery,
  canReviewForwardDelivery,
} from "../mail-forwarding.ts";
import type { z } from "zod";

const emptyConditions = (): c.ForwardConditions => ({
  fromContains: "",
  toContains: "",
  subjectContains: "",
  bodyContains: "",
});
type DestinationInput = z.output<typeof c.forwardDestinationInput>;
type RuleInput = z.output<typeof c.forwardRuleInput>;
export const invoiceComparisons: { value: InvoiceCondition["comparison"]; label: string }[] = [
  { value: "gt", label: "Greater than" },
  { value: "gte", label: "At least" },
  { value: "lt", label: "Less than" },
  { value: "lte", label: "At most" },
  { value: "eq", label: "Equal to" },
  { value: "neq", label: "Not equal to" },
];
export function invoiceAmountLabel(amountMinor: number) {
  return `${Math.floor(amountMinor / 100)}.${String(amountMinor % 100).padStart(2, "0")}`;
}
export function invoiceConditionSummary(condition: InvoiceCondition) {
  const comparison = invoiceComparisons
    .find((item) => item.value === condition.comparison)!
    .label.toLowerCase();
  return `Invoice total ${comparison} ${condition.currency} ${invoiceAmountLabel(condition.amountMinor)}`;
}
export function invoicePreviewReasonLabel(reason: string | null) {
  const labels: Record<string, string> = {
    pending: "Invoice extraction is queued. Resume the preview when ready to continue.",
    processing: "Invoice extraction is in progress. Check its result before resuming.",
    low_confidence: "The extracted total is uncertain. Review the source message.",
    missing_evidence: "No usable invoice evidence is available.",
    missing_value: "The message did not provide every required invoice value.",
    invalid_evidence: "The extracted values could not be verified against the source.",
    stale_evidence: "The source or extraction settings changed. Run a new preview.",
    incomplete_source: "The source is incomplete. This preview cannot establish a match.",
    input_too_large: "The source exceeds the supported preview size.",
    source_changed: "The source changed. Run a new preview.",
    provider_unavailable: "Invoice extraction is unavailable. No copy was sent.",
    truncated: "The extraction was incomplete. This preview cannot establish a match.",
    ambiguous_amount: "The invoice amount is ambiguous.",
    unsupported_currency: "The message does not state a supported currency code.",
    amount_disagreement: "The amount and its source quote disagree.",
    unpaired_evidence: "The amount and currency could not be verified together.",
    rule_changed: "The saved rule changed. Select its current version.",
    extraction_pending: "Invoice extraction is queued. Check the result later.",
    extraction_processing: "Invoice extraction is in progress. Check the result later.",
    review_required: "Review the source and destination before releasing any live copy.",
    conditions_not_met: "The message does not satisfy the saved text conditions.",
    category_pending: "The required category has not been established.",
    category_changed: "The message is in a different category.",
    category_low_confidence: "The required category is uncertain.",
    classification_pending: "The required category has not been established.",
    classification_changed: "A manual category change does not establish an automatic match.",
    classification_unavailable: "The category could not be determined automatically.",
    budget_wait: "The workspace extraction budget is temporarily used up. Check later.",
    budget_unavailable: "The workspace extraction budget is unavailable.",
    capacity: "The workspace extraction queue is full. Check later.",
    attempts_exhausted: "Invoice extraction could not finish within its attempt limit.",
    consumer_changed: "The saved rule or source changed. Select the current rule and message.",
    destination_changed: "The forwarding destination changed. Review the saved rule.",
    mail_unavailable: "The selected message is no longer available for this preview.",
    cancelled: "This preview is no longer current. Select the saved rule and message again.",
  };
  return reason
    ? (labels[reason] ?? "A reliable invoice comparison is unavailable. No copy was sent.")
    : "";
}
type PreviewMail = { id: string; subject: string; from: string };
type PreviewAttempt = { ruleId: string; revision: number; mailId: string; extractionId?: string };
export function forwardingStateLabel(state: c.ForwardDelivery["state"]) {
  return {
    classifying: "Waiting for analysis",
    held: "Held — sender not verified",
    pending: "Queued",
    processing: "Processing",
    retry: "Waiting to retry",
    sent: "Accepted by provider",
    failed: "Failed",
    unknown: "Acceptance unknown — review required",
    cancelled: "Cancelled",
    suppressed: "Suppressed",
  }[state];
}
const categoryReasons: Record<string, string> = {
  facts_review_required:
    "Fact conditions matched. Review the source and destination before releasing this copy.",
  invoice_review_required:
    "Invoice condition matched. Review the source and destination before releasing this copy.",
  extraction_unavailable: "Invoice evidence is unavailable, so this copy was not forwarded.",
  invoice_no_match: "The invoice condition did not match, so this copy was not forwarded.",
  classification_unavailable:
    "The category could not be determined automatically, so this message was not forwarded.",
  low_confidence: "The category was uncertain, so this message was not forwarded.",
  classification_changed:
    "The category was changed manually during automatic categorisation; not forwarded.",
  rule_changed: "The rule changed before classification finished; not forwarded.",
  sending_stopped: "Sending is paused for this workspace. This copy waits until it resumes.",
};
export function forwardingReasonLabel(reason: string) {
  return categoryReasons[reason] ?? reason;
}
export const MailForwardingModel = createModel(
  (api: ApiClient, workspace: ReadonlySignal<string | null>, newId: () => string) => {
    const destinations = signal<c.ForwardDestination[]>([]),
      rules = signal<c.ForwardRule[]>([]),
      deliveries = signal<c.ForwardDelivery[]>([]),
      mailboxes = signal<Mailbox[]>([]),
      categories = signal<Category[]>([]);
    const destinationCursor = signal<string | null>(null),
      ruleCursor = signal<string | null>(null),
      deliveryCursor = signal<string | null>(null);
    const status = signal<"idle" | "loading" | "ready" | "error">("idle"),
      busy = signal(false),
      stale = signal(false),
      error = signal<string | null>(null),
      notice = signal("");
    const editingRule = signal<c.ForwardRule | null>(null),
      pendingDestinationId = signal<string | null>(null),
      pendingRuleId = signal<string | null>(null);
    const invoiceEnabled = signal(false),
      invoiceAmount = signal("1000.00"),
      invoiceCurrency = signal<InvoiceCondition["currency"]>("EUR"),
      invoiceComparison = signal<InvoiceCondition["comparison"]>("gt");
    const invoiceAmountMinor = computed(() =>
      /^(?:0|[1-9]\d*)(?:[.,]\d{2})?$/.test(invoiceAmount.value)
        ? parseInvoiceAmountMinor(invoiceAmount.value)
        : null,
    );
    const invoiceAmountError = computed(() =>
      invoiceEnabled.value && invoiceAmountMinor.value === null
        ? "Enter an amount from 0 to 1000000000, with either no decimals or exactly two."
        : undefined,
    );
    const previewRule = signal<c.ForwardRule | null>(null),
      previewMailOptions = signal<PreviewMail[]>([]),
      previewMailId = signal(""),
      previewMailCursor = signal<string | null>(null),
      previewResult = signal<InvoicePreview | null>(null),
      previewStatus = signal<"idle" | "loading-mail" | "checking" | "ready" | "unknown" | "error">(
        "idle",
      ),
      previewError = signal<string | null>(null),
      pendingPreviewAttempt = signal<PreviewAttempt | null>(null),
      previewUnconfirmed = signal(false),
      checkedUnknownPreview = signal(false);
    let previewGeneration = 0,
      previewController = new AbortController();
    let destinationAttempt: DestinationInput | null = null,
      ruleAttempt: RuleInput | null = null;
    let generation = 0,
      controller = new AbortController();
    let definiteRejection = false;
    const current = (version: number) => version === generation && !controller.signal.aborted;
    const canWrite = computed(
      () =>
        Boolean(workspace.value) &&
        status.value === "ready" &&
        !busy.value &&
        !stale.value &&
        previewStatus.value !== "checking" &&
        previewStatus.value !== "loading-mail" &&
        !previewUnconfirmed.value,
    );
    const destination = createForm(
      c.forwardDestinationInput.omit({ id: true }),
      { address: "" },
      async (input) => {
        if (!canWrite.peek()) return false;
        const version = generation,
          body = destinationAttempt ?? { id: newId(), ...input };
        destinationAttempt = body;
        pendingDestinationId.value = body.id;
        const ok = await mutate(async () => {
          const result = await api.call(c.createForwardDestination, {
            body,
            signal: controller.signal,
          });
          return () => {
            upsert(destinations, result.destination);
            destinationAttempt = null;
            pendingDestinationId.value = null;
            destination.reset();
            notice.value =
              "Confirmation requested. The recipient must open the email and explicitly confirm before a rule can use this address.";
          };
        });
        if (!ok && current(version) && definiteRejection) {
          destinationAttempt = null;
          pendingDestinationId.value = null;
        }
        return ok;
      },
    );
    const rule = createForm(
      // The server defaults an omitted category for older clients; this form always sends one.
      c.forwardRuleInput.omit({ id: true }).extend({
        categoryId: c.forwardRuleCategory,
        invoiceCondition: invoiceConditionSchema.nullable(),
      }),
      {
        mailboxId: "",
        destinationId: "",
        name: "",
        enabled: true,
        conditions: emptyConditions(),
        categoryId: null,
        invoiceCondition: null,
      },
      async (input) => {
        if (!canSaveRule.peek()) return false;
        const existing = editingRule.peek();
        if (existing)
          return mutate(async () => {
            const result = await api.call(c.updateForwardRule, {
              params: { id: existing.id },
              body: { ...input, revision: existing.revision },
              signal: controller.signal,
            });
            return () => {
              upsert(rules, result.rule);
              resetRule();
              notice.value =
                "Rule saved. It applies to future incoming mail; inbox copies are always kept.";
            };
          });
        const version = generation,
          body = ruleAttempt ?? { id: newId(), ...input };
        ruleAttempt = body;
        pendingRuleId.value = body.id;
        const ok = await mutate(async () => {
          const result = await api.call(c.createForwardRule, { body, signal: controller.signal });
          return () => {
            upsert(rules, result.rule);
            ruleAttempt = null;
            pendingRuleId.value = null;
            resetRule();
            notice.value = "Rule created for future incoming mail. Inbox copies are always kept.";
          };
        });
        if (!ok && current(version) && definiteRejection) {
          ruleAttempt = null;
          pendingRuleId.value = null;
        }
        return ok;
      },
    );
    const canSaveRule = computed(
      () =>
        canWrite.value &&
        rule.isValid.value &&
        (!invoiceEnabled.value || invoiceAmountMinor.value !== null) &&
        (!rule.fields.enabled.value ||
          destinations.value.some(
            (row) => row.id === rule.fields.destinationId.value && row.state === "verified",
          )),
    );
    function defaults() {
      rule.fields.mailboxId.value = mailboxes.peek()[0]?.id ?? "";
      rule.fields.destinationId.value =
        destinations.peek().find((item) => item.state === "verified")?.id ?? "";
    }
    function resetRule() {
      editingRule.value = null;
      rule.reset();
      defaults();
      resetInvoice();
    }
    function resetInvoice(condition: InvoiceCondition | null = null) {
      batch(() => {
        invoiceEnabled.value = condition !== null;
        invoiceAmount.value = invoiceAmountLabel(condition?.amountMinor ?? 100000);
        invoiceCurrency.value = condition?.currency ?? "EUR";
        invoiceComparison.value = condition?.comparison ?? "gt";
        rule.fields.invoiceCondition.value = condition;
      });
    }
    effect(() => {
      const enabled = invoiceEnabled.value,
        amount = invoiceAmountMinor.value,
        currency = invoiceCurrency.value,
        comparison = invoiceComparison.value;
      rule.fields.invoiceCondition.value =
        enabled && amount !== null
          ? { amountMinor: amount, currency, comparison, mode: "review" }
          : null;
    });
    function editorIdentity(track = false) {
      const read = <T>(value: ReadonlySignal<T>) => (track ? value.value : value.peek());
      return JSON.stringify({
        editingId: read(editingRule)?.id ?? null,
        name: read(rule.fields.name),
        mailboxId: read(rule.fields.mailboxId),
        destinationId: read(rule.fields.destinationId),
        enabled: read(rule.fields.enabled),
        conditions: read(rule.fields.conditions),
        categoryId: read(rule.fields.categoryId),
        invoiceEnabled: read(invoiceEnabled),
        invoiceAmount: read(invoiceAmount),
        invoiceCurrency: read(invoiceCurrency),
        invoiceComparison: read(invoiceComparison),
      });
    }
    function invalidatePreview(clearSelection: boolean) {
      previewGeneration++;
      previewController.abort();
      previewController = new AbortController();
      batch(() => {
        previewResult.value = null;
        previewError.value = null;
        previewStatus.value = "idle";
        previewUnconfirmed.value = false;
        pendingPreviewAttempt.value = null;
        if (clearSelection) {
          previewRule.value = null;
          previewMailOptions.value = [];
          previewMailId.value = "";
          previewMailCursor.value = null;
        }
      });
      checkedUnknownPreview.value = false;
    }
    effect(() => {
      // Editor changes invalidate visible results and every in-flight completion.
      void editorIdentity(true);
      invalidatePreview(true);
    });
    effect(() => {
      const selected = previewRule.value;
      const savedRules = rules.value;
      const saved = selected && savedRules.find((item) => item.id === selected.id);
      if (selected && (!saved || saved.revision !== selected.revision)) invalidatePreview(true);
    });
    effect(() => {
      void previewMailId.value;
      invalidatePreview(false);
    });
    const canPreviewCheck = computed(
      () =>
        Boolean(workspace.value) &&
        status.value === "ready" &&
        !busy.value &&
        !stale.value &&
        previewStatus.value !== "checking" &&
        previewStatus.value !== "loading-mail" &&
        pendingPreviewAttempt.value !== null,
    );
    const canPreviewStart = computed(
      () =>
        canWrite.value &&
        previewRule.value?.invoiceCondition !== null &&
        Boolean(previewRule.value) &&
        previewMailOptions.value.some((item) => item.id === previewMailId.value) &&
        !previewUnconfirmed.value &&
        pendingPreviewAttempt.value === null,
    );
    const previewNeedsResume = computed(
      () =>
        !previewUnconfirmed.value &&
        (previewResult.value?.state === "pending" || previewResult.value?.state === "processing"),
    );
    const canPreviewRetry = computed(
      () =>
        canPreviewCheck.value &&
        ((previewUnconfirmed.value && checkedUnknownPreview.value) || previewNeedsResume.value),
    );
    function previewCurrent(
      version: number,
      scope: number,
      fingerprint: string,
      attempt: PreviewAttempt,
    ) {
      return (
        current(version) &&
        scope === previewGeneration &&
        !previewController.signal.aborted &&
        editorIdentity() === fingerprint &&
        previewRule.peek()?.id === attempt.ruleId &&
        previewRule.peek()?.revision === attempt.revision &&
        previewMailId.peek() === attempt.mailId &&
        rules
          .peek()
          .some((item) => item.id === attempt.ruleId && item.revision === attempt.revision)
      );
    }
    async function loadPreviewMail(more = false) {
      const selected = previewRule.peek();
      if (!selected || !canWrite.peek() || (more && !previewMailCursor.peek())) return false;
      const version = generation,
        scope = previewGeneration,
        fingerprint = editorIdentity(),
        attempt = {
          ruleId: selected.id,
          revision: selected.revision,
          mailId: previewMailId.peek(),
        };
      previewStatus.value = "loading-mail";
      previewError.value = null;
      previewResult.value = null;
      try {
        const result = await api.call(listMail, {
          query: {
            mailboxId: selected.mailboxId,
            ...(more ? { cursor: previewMailCursor.peek()! } : {}),
          },
          signal: previewController.signal,
        });
        if (!previewCurrent(version, scope, fingerprint, attempt)) return false;
        const options = result.messages
          .filter((item) => item.mailboxId === selected.mailboxId && item.folder !== "drafts")
          .map(({ id, subject, from }) => ({ id, subject, from }));
        previewMailOptions.value = more
          ? [
              ...previewMailOptions.peek(),
              ...options.filter(
                (item) => !previewMailOptions.peek().some((old) => old.id === item.id),
              ),
            ]
          : options;
        previewMailCursor.value = result.nextCursor;
        if (
          !more &&
          previewMailId.peek() &&
          !options.some((item) => item.id === previewMailId.peek())
        ) {
          invalidatePreview(false);
          previewMailId.value = "";
        }
        previewStatus.value = "idle";
        return true;
      } catch (caught) {
        if (previewCurrent(version, scope, fingerprint, attempt)) {
          previewError.value = errorMessage(caught);
          previewStatus.value = "error";
        }
        return false;
      }
    }
    async function runPreview(kind: "start" | "check" | "retry") {
      if (
        kind === "start"
          ? !canPreviewStart.peek()
          : kind === "check"
            ? !canPreviewCheck.peek()
            : !canPreviewRetry.peek()
      )
        return false;
      const selected = previewRule.peek()!;
      const attempt: PreviewAttempt =
        kind === "start"
          ? { ruleId: selected.id, revision: selected.revision, mailId: previewMailId.peek() }
          : { ...pendingPreviewAttempt.peek()! };
      const version = generation,
        scope = previewGeneration,
        fingerprint = editorIdentity(),
        wasUnconfirmed = previewUnconfirmed.peek();
      pendingPreviewAttempt.value = Object.freeze(attempt);
      previewStatus.value = "checking";
      previewError.value = null;
      previewResult.value = null;
      checkedUnknownPreview.value = false;
      try {
        const result =
          kind === "check"
            ? await api.call(getInvoicePreview, {
                params: { id: attempt.ruleId },
                query: {
                  revision: attempt.revision,
                  mailId: attempt.mailId,
                  ...(attempt.extractionId ? { extractionId: attempt.extractionId } : {}),
                },
                signal: previewController.signal,
              })
            : await api.call(requestInvoicePreview, {
                params: { id: attempt.ruleId },
                body: {
                  revision: attempt.revision,
                  mailId: attempt.mailId,
                  ...(attempt.extractionId ? { extractionId: attempt.extractionId } : {}),
                },
                signal: previewController.signal,
              });
        if (!previewCurrent(version, scope, fingerprint, attempt)) return false;
        const resultPreview = result.preview;
        if (
          resultPreview.ruleId !== attempt.ruleId ||
          resultPreview.ruleRevision !== attempt.revision ||
          resultPreview.mailId !== attempt.mailId ||
          (attempt.extractionId && resultPreview.extractionId !== attempt.extractionId) ||
          JSON.stringify(resultPreview.condition) !== JSON.stringify(selected.invoiceCondition) ||
          (resultPreview.evidence !== null &&
            resultPreview.evidence.binding.mailId !== attempt.mailId) ||
          (resultPreview.outcome === "match" &&
            (resultPreview.state !== "ready" ||
              resultPreview.evidence === null ||
              resultPreview.extractionId === null))
        )
          throw new Error(
            "The preview receipt does not match this saved rule and message. Check the result again.",
          );
        batch(() => {
          previewResult.value = resultPreview;
          pendingPreviewAttempt.value = Object.freeze({
            ...attempt,
            ...(resultPreview.extractionId ? { extractionId: resultPreview.extractionId } : {}),
          });
          previewStatus.value = resultPreview.state === "unknown" ? "unknown" : "ready";
          previewUnconfirmed.value =
            kind === "check" && wasUnconfirmed && resultPreview.extractionId === null;
          checkedUnknownPreview.value = previewUnconfirmed.peek();
        });
        return true;
      } catch (caught) {
        if (previewCurrent(version, scope, fingerprint, attempt)) {
          const definite =
            caught instanceof ApiError &&
            caught.status >= 400 &&
            caught.status < 500 &&
            caught.status !== 408;
          previewError.value = errorMessage(caught);
          previewStatus.value = "unknown";
          if (kind !== "check") previewUnconfirmed.value = !definite;
          if (kind === "check" && previewUnconfirmed.peek()) checkedUnknownPreview.value = true;
          if (definite && kind !== "check") pendingPreviewAttempt.value = null;
          // A failed GET authorizes only an exact source/job retry, never a changed-input POST.
        }
        return false;
      }
    }
    function upsert<T extends { id: string }>(list: { value: T[]; peek(): T[] }, item: T) {
      list.value = list.peek().some((old) => old.id === item.id)
        ? list.peek().map((old) => (old.id === item.id ? item : old))
        : [item, ...list.peek()];
    }
    async function mutate(operation: () => Promise<() => void>) {
      if (!canWrite.peek()) return false;
      const version = generation;
      busy.value = true;
      definiteRejection = false;
      error.value = null;
      notice.value = "";
      try {
        const apply = await operation();
        if (!current(version)) return false;
        apply();
        return true;
      } catch (caught) {
        if (current(version)) {
          error.value = errorMessage(caught);
          definiteRejection =
            caught instanceof ApiError &&
            caught.status >= 400 &&
            caught.status < 500 &&
            caught.status !== 408;
          if (!definiteRejection || (caught instanceof ApiError && caught.status === 409)) {
            stale.value = true;
            notice.value =
              "Refresh forwarding to review current server state before another change. Pending creates keep the same request identity.";
          }
        }
        return false;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    /** `quiet` reloads in the background, e.g. when the person returns to the tab. */
    async function refresh(options: { quiet?: boolean } = {}) {
      if (
        !workspace.peek() ||
        busy.peek() ||
        status.peek() === "loading" ||
        previewUnconfirmed.peek() ||
        previewStatus.peek() === "checking" ||
        previewStatus.peek() === "loading-mail"
      )
        return false;
      const version = generation,
        // The first load has nothing to compare against, so it stays quiet.
        firstLoad = status.peek() === "idle";
      status.value = "loading";
      error.value = null;
      try {
        const [d, r, j, boxes, cats] = await Promise.all([
          api.call(c.listForwardDestinations, { query: {}, signal: controller.signal }),
          api.call(c.listForwardRules, { query: {}, signal: controller.signal }),
          api.call(c.listForwardDeliveries, { query: {}, signal: controller.signal }),
          api.call(listMailboxes, { signal: controller.signal }),
          api.call(listCategories, { signal: controller.signal }),
        ]);
        if (!current(version)) return false;
        let confirmedDestination: c.ForwardDestination | null = null,
          confirmedRule: c.ForwardRule | null = null;
        if (destinationAttempt) {
          try {
            confirmedDestination = (
              await api.call(c.getForwardDestination, {
                params: { id: destinationAttempt.id },
                signal: controller.signal,
              })
            ).destination;
          } catch (caught) {
            if (!(caught instanceof ApiError) || caught.status !== 404) throw caught;
          }
        }
        if (!current(version)) return false;
        if (ruleAttempt) {
          try {
            confirmedRule = (
              await api.call(c.getForwardRule, {
                params: { id: ruleAttempt.id },
                signal: controller.signal,
              })
            ).rule;
          } catch (caught) {
            if (!(caught instanceof ApiError) || caught.status !== 404) throw caught;
          }
        }
        if (!current(version)) return false;
        destinations.value = d.destinations;
        destinationCursor.value = d.nextCursor;
        rules.value = r.rules;
        ruleCursor.value = r.nextCursor;
        deliveries.value = j.deliveries;
        deliveryCursor.value = j.nextCursor;
        mailboxes.value = boxes.mailboxes;
        categories.value = cats.categories;
        if (confirmedDestination) {
          upsert(destinations, confirmedDestination);
          destinationAttempt = null;
          pendingDestinationId.value = null;
          destination.reset({ cancelPending: true });
        }
        if (confirmedRule) {
          upsert(rules, confirmedRule);
          ruleAttempt = null;
          pendingRuleId.value = null;
        }
        if (!ruleAttempt) resetRule();
        stale.value = false;
        status.value = "ready";
        notice.value =
          confirmedDestination || confirmedRule
            ? "The pending create was confirmed by the server. Review the saved record below."
            : destinationAttempt || ruleAttempt
              ? "No saved create was found. Retry the unchanged request using its original identity."
              : firstLoad || options.quiet
                ? ""
                : "Forwarding refreshed. Review the current settings before making a change.";
        return true;
      } catch (caught) {
        if (current(version)) {
          error.value = errorMessage(caught);
          status.value = "error";
          stale.value = true;
        }
        return false;
      }
    }
    async function more(kind: "destinations" | "rules" | "deliveries") {
      if (!canWrite.peek()) return false;
      const version = generation;
      busy.value = true;
      error.value = null;
      try {
        if (kind === "destinations" && destinationCursor.peek()) {
          const result = await api.call(c.listForwardDestinations, {
            query: { cursor: destinationCursor.peek()! },
            signal: controller.signal,
          });
          if (!current(version)) return false;
          for (const row of result.destinations)
            if (!destinations.peek().some((old) => old.id === row.id))
              destinations.value = [...destinations.peek(), row];
          destinationCursor.value = result.nextCursor;
        } else if (kind === "rules" && ruleCursor.peek()) {
          const result = await api.call(c.listForwardRules, {
            query: { cursor: ruleCursor.peek()! },
            signal: controller.signal,
          });
          if (!current(version)) return false;
          for (const row of result.rules)
            if (!rules.peek().some((old) => old.id === row.id))
              rules.value = [...rules.peek(), row];
          ruleCursor.value = result.nextCursor;
        } else if (kind === "deliveries" && deliveryCursor.peek()) {
          const result = await api.call(c.listForwardDeliveries, {
            query: { cursor: deliveryCursor.peek()! },
            signal: controller.signal,
          });
          if (!current(version)) return false;
          for (const row of result.deliveries)
            if (!deliveries.peek().some((old) => old.id === row.id))
              deliveries.value = [...deliveries.peek(), row];
          deliveryCursor.value = result.nextCursor;
        }
        return true;
      } catch (caught) {
        if (current(version)) error.value = errorMessage(caught);
        return false;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    effect(() => {
      const key = workspace.value;
      generation++;
      controller.abort();
      controller = new AbortController();
      destinations.value = [];
      rules.value = [];
      deliveries.value = [];
      mailboxes.value = [];
      categories.value = [];
      destinationCursor.value = null;
      ruleCursor.value = null;
      deliveryCursor.value = null;
      destinationAttempt = null;
      ruleAttempt = null;
      pendingDestinationId.value = null;
      pendingRuleId.value = null;
      editingRule.value = null;
      invalidatePreview(true);
      resetInvoice();
      status.value = "idle";
      busy.value = false;
      stale.value = false;
      error.value = null;
      notice.value = "";
      destination.reset({ cancelPending: true });
      rule.reset({ cancelPending: true });
      if (key) void refresh();
      return () => {
        generation++;
        controller.abort();
        previewGeneration++;
        previewController.abort();
      };
    });
    return {
      destinations,
      rules,
      deliveries,
      mailboxes,
      categories,
      destinationCursor,
      ruleCursor,
      deliveryCursor,
      status,
      busy,
      stale,
      error,
      notice,
      canWrite,
      canSaveRule,
      destination,
      rule,
      editingRule,
      pendingDestinationId,
      pendingRuleId,
      invoiceEnabled,
      invoiceAmount,
      invoiceCurrency,
      invoiceComparison,
      invoiceAmountError,
      previewRule,
      previewMailOptions,
      previewMailId,
      previewMailCursor,
      previewResult,
      previewStatus,
      previewError,
      previewUnconfirmed,
      previewNeedsResume,
      pendingPreviewAttempt,
      canPreviewStart,
      canPreviewCheck,
      canPreviewRetry,
      loadPreviewMail,
      startPreview: () => runPreview("start"),
      checkPreview: () => runPreview("check"),
      retryPreview: () => runPreview("retry"),
      selectPreviewRule(row: c.ForwardRule) {
        if (
          !canWrite.peek() ||
          !row.invoiceCondition ||
          !rules.peek().some((item) => item.id === row.id && item.revision === row.revision)
        )
          return;
        invalidatePreview(true);
        previewRule.value = row;
        void loadPreviewMail();
      },
      selectPreviewMail(id: string) {
        if (!canWrite.peek() || !previewMailOptions.peek().some((item) => item.id === id)) return;
        invalidatePreview(false);
        previewMailId.value = id;
      },
      closePreview() {
        if (!previewUnconfirmed.peek() && previewStatus.peek() !== "checking")
          invalidatePreview(true);
      },
      refresh,
      more,
      setCondition(key: Exclude<keyof c.ForwardConditions, "details">, value: string) {
        rule.fields.conditions.value = { ...rule.fields.conditions.peek(), [key]: value };
      },
      editRule(row: c.ForwardRule) {
        if (!canWrite.peek() || pendingRuleId.peek()) return;
        rule.reset({ cancelPending: true });
        editingRule.value = row;
        rule.fields.name.value = row.name;
        rule.fields.mailboxId.value = row.mailboxId;
        rule.fields.destinationId.value = row.destinationId;
        rule.fields.enabled.value = row.enabled;
        rule.fields.conditions.value = { ...row.conditions };
        rule.fields.categoryId.value = row.categoryId;
        resetInvoice(row.invoiceCondition);
      },
      cancelEdit() {
        if (canWrite.peek() && !pendingRuleId.peek()) resetRule();
      },
      resend(row: c.ForwardDestination) {
        return mutate(async () => {
          const result = await api.call(c.resendForwardDestination, {
            params: { id: row.id },
            body: { revision: row.revision },
            signal: controller.signal,
          });
          return () => {
            upsert(destinations, result.destination);
            notice.value =
              "A new confirmation email was requested. Open the newest link and confirm explicitly.";
          };
        });
      },
      disableDestination(row: c.ForwardDestination) {
        return mutate(async () => {
          const result = await api.call(c.disableForwardDestination, {
            params: { id: row.id },
            body: { revision: row.revision },
            signal: controller.signal,
          });
          return () => {
            upsert(destinations, result.destination);
            notice.value =
              "Destination disabled. Queued copies stop when policy is checked. Copies already being sent may finish; accepted copies cannot be recalled.";
          };
        });
      },
      disableRule(row: c.ForwardRule) {
        return mutate(async () => {
          const result = await api.call(c.updateForwardRule, {
            params: { id: row.id },
            body: {
              mailboxId: row.mailboxId,
              destinationId: row.destinationId,
              name: row.name,
              enabled: false,
              conditions: row.conditions,
              categoryId: row.categoryId,
              invoiceCondition: row.invoiceCondition,
              revision: row.revision,
            },
            signal: controller.signal,
          });
          return () => {
            upsert(rules, result.rule);
            notice.value =
              "Rule disabled. Queued copies stop when policy is checked. Copies already being sent may finish; accepted copies cannot be recalled.";
          };
        });
      },
      removeRule(row: c.ForwardRule) {
        return mutate(async () => {
          await api.call(c.removeForwardRule, {
            params: { id: row.id },
            body: { revision: row.revision },
            signal: controller.signal,
          });
          return () => {
            rules.value = rules.peek().filter((item) => item.id !== row.id);
            if (editingRule.peek()?.id === row.id) resetRule();
            notice.value = "Rule removed. Existing inbox copies and the delivery journal are kept.";
          };
        });
      },
      retry(row: c.ForwardDelivery) {
        if (!canRetryForwardDelivery(row)) return Promise.resolve(false);
        return mutate(async () => {
          const result = await api.call(c.retryForwardDelivery, {
            params: { id: row.id },
            body: { revision: row.revision },
            signal: controller.signal,
          });
          return () => {
            upsert(deliveries, result.delivery);
            notice.value = "Retry queued after the server checked that another attempt is safe.";
          };
        });
      },
      review(row: c.ForwardDelivery, decision: "release" | "discard") {
        if (!canReviewForwardDelivery(row)) return Promise.resolve(false);
        return mutate(async () => {
          const result = await api.call(c.reviewForwardDelivery, {
            params: { id: row.id },
            body: { revision: row.revision, decision },
            signal: controller.signal,
          });
          return () => {
            upsert(deliveries, result.delivery);
            notice.value =
              result.delivery.state === "pending"
                ? "Copy released. It is queued for forwarding."
                : decision === "discard"
                  ? "Copy discarded. The message stays in the inbox."
                  : "Forwarding policy changed, so the copy was cancelled. The message stays in the inbox.";
          };
        });
      },
      resolve(row: c.ForwardDelivery, outcome: "sent" | "not_sent") {
        if (!canResolveForwardDelivery(row)) return Promise.resolve(false);
        return mutate(async () => {
          const result = await api.call(c.resolveForwardDelivery, {
            params: { id: row.id },
            body: { revision: row.revision, outcome },
            signal: controller.signal,
          });
          return () => {
            upsert(deliveries, result.delivery);
            notice.value =
              outcome === "sent"
                ? "External review recorded provider acceptance. No new copy was sent."
                : "External review recorded non-acceptance. Review its current state before a safe retry.";
          };
        });
      },
    };
  },
);
export type MailForwardingModel = InstanceType<typeof MailForwardingModel>;

export const ForwardingConfirmationModel = createModel(
  (api: ApiClient, token: ReadonlySignal<string>) => {
    const busy = signal(false),
      confirmed = signal(false),
      error = signal<string | null>(null);
    let generation = 0,
      controller = new AbortController();
    const canConfirm = computed(
      () => /^[a-f0-9]{64}$/.test(token.value) && !busy.value && !confirmed.value,
    );
    effect(() => {
      void token.value;
      generation++;
      controller.abort();
      controller = new AbortController();
      busy.value = false;
      confirmed.value = false;
      error.value = null;
      return () => {
        generation++;
        controller.abort();
      };
    });
    return {
      busy,
      confirmed,
      error,
      canConfirm,
      async confirm() {
        if (!canConfirm.peek()) return false;
        const version = generation;
        busy.value = true;
        error.value = null;
        try {
          await api.call(c.confirmForwardDestination, {
            body: { token: token.peek() },
            signal: controller.signal,
          });
          if (version !== generation || controller.signal.aborted) return false;
          confirmed.value = true;
          return true;
        } catch (caught) {
          if (version === generation && !controller.signal.aborted)
            error.value = errorMessage(caught);
          return false;
        } finally {
          if (version === generation && !controller.signal.aborted) busy.value = false;
        }
      },
    };
  },
);
