import type { SuggestedTask } from "../mail-suggestions.ts";
import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { z } from "zod";
import { ApiError, type ApiClient } from "../api/client.ts";
import * as c from "../contracts/notion.ts";
import {
  getMailInvoiceFacts,
  requestMailInvoiceFacts,
  type MailInvoiceFacts,
} from "../contracts/mail-invoice-facts.ts";
import {
  INVOICE_REVIEW_MIN_CONFIDENCE,
  INVOICE_REVIEW_MAX_P_NULL,
} from "../contracts/mail-extraction.ts";
import {
  notionTaskValuesSchema,
  type NotionTaskValues,
  type NotionTaskReceipt,
} from "../contracts/notion-types.ts";
import { createForm } from "./form.ts";
import type { NotionAuthorizationStore } from "./notion-connection.ts";

export interface NotionTaskContext {
  storageKey: string;
  authorityKey: string;
  mailId: string;
  subject: string;
  canAnalyzeInvoices?: boolean;
  suggestedTask?: SuggestedTask;
}
export function invoiceTaskAmount(amountMinor: number) {
  return `${Math.floor(amountMinor / 100)}.${String(amountMinor % 100).padStart(2, "0")}`;
}
export function invoiceTaskReason(reason: string | null) {
  const labels: Record<string, string> = {
    pending: "Analysis is queued. Resume when ready to continue.",
    processing: "Analysis is in progress. Check its result before resuming.",
    missing_evidence: "No invoice analysis is available yet.",
    missing_value: "The message did not provide every required invoice value.",
    low_confidence: "The extracted values are uncertain. Enter the task fields yourself.",
    source_changed: "The message changed. Load its current facts again.",
    stale_evidence: "The message or analysis settings changed. Load current facts again.",
    budget_wait: "The workspace analysis budget is temporarily used up. Check later.",
    input_too_large: "This message exceeds the supported analysis size.",
    incomplete_source: "The source is incomplete. Enter the task fields yourself.",
    provider_unavailable: "Invoice analysis is unavailable. Enter the task fields yourself.",
  };
  return reason
    ? (labels[reason] ?? "No reliable invoice facts are available. Enter the task fields yourself.")
    : "";
}
export function notionTaskLabel(receipt: NotionTaskReceipt) {
  if (receipt.taskState === "conflict") return "Task needs review";
  return {
    preparing: "Preparing task",
    writing: "Task creation in progress",
    created: "Task created",
    not_created: "Notion did not create this task",
    unknown: "Task creation is uncertain",
    conflict: "Task needs review",
    cancelled: "Task request stopped before creation",
  }[receipt.attempt.state];
}
type Settings = z.output<typeof c.getNotionSettings.response>;
type Choice = z.output<typeof c.getNotionTaskOptions.response>["choices"][number];
type Review = {
  values: NotionTaskValues;
  mappingId: string;
  mappingRevision: number;
  dataSourceId: string;
  destination: string;
  retry: { id: string; revision: number } | null;
};
const savedId = z.object({ id: z.uuid() }).strict();
const failure = (caught: unknown) =>
  caught instanceof ApiError
    ? caught.message
    : "Notion task could not be confirmed. Check its status before continuing.";

/** A form/review/confirm flow shared by web and native. Reload and uncertainty
 * use GETs only. Only the operation UUID is stored before an explicit POST.
 */
export const NotionTaskModel = createModel(
  (
    api: ApiClient,
    context: ReadonlySignal<NotionTaskContext | null>,
    store: NotionAuthorizationStore,
    newId: () => string,
  ) => {
    const settings = signal<Settings | null>(null),
      receipt = signal<NotionTaskReceipt | null>(null),
      review = signal<Review | null>(null),
      retry = signal<{ id: string; revision: number } | null>(null),
      status = signal<"idle" | "loading" | "ready" | "error">("idle"),
      busy = signal(false),
      stale = signal(false),
      error = signal<string | null>(null),
      notice = signal(""),
      unrecorded = signal(false),
      projects = signal<Choice[]>([]),
      people = signal<Choice[]>([]),
      projectCursor = signal<string | null>(null),
      peopleCursor = signal<string | null>(null),
      projectsComplete = signal(false),
      peopleComplete = signal(false);
    let epoch = 0,
      controller = new AbortController();
    const invoiceFacts = signal<MailInvoiceFacts | null>(null),
      invoiceStatus = signal<"idle" | "loading" | "ready" | "error">("idle"),
      invoiceError = signal<string | null>(null),
      invoiceAttempt = signal<{ mailId: string; extractionId?: string } | null>(null),
      invoiceUnconfirmed = signal(false),
      invoiceChecked = signal(false);
    let invoiceVersion = 0,
      invoiceController = new AbortController(),
      editorRevision = 0;
    function clearInvoice() {
      invoiceVersion++;
      invoiceController.abort();
      invoiceController = new AbortController();
      invoiceFacts.value = null;
      invoiceStatus.value = "idle";
      invoiceError.value = null;
      invoiceAttempt.value = null;
      invoiceUnconfirmed.value = false;
      invoiceChecked.value = false;
    }
    const projectCursors = new Set<string>(),
      peopleCursors = new Set<string>();
    const current = (version: number) =>
      version === epoch && !controller.signal.aborted && Boolean(context.peek());
    const ready = computed(
      () => Boolean(context.value) && status.value === "ready" && !busy.value && !stale.value,
    );
    const destinationReady = computed(
      () =>
        ready.value &&
        Boolean(settings.value?.available) &&
        settings.value?.connection?.state === "active" &&
        Boolean(settings.value?.mapping?.enabled),
    );
    const canReview = computed(
      () =>
        destinationReady.value &&
        !unrecorded.value &&
        (!receipt.value ||
          (Boolean(retry.value) &&
            receipt.value.attempt.canRetry &&
            receipt.value.taskState === "open")),
    );
    const canCommit = computed(
      () =>
        canReview.value &&
        Boolean(review.value) &&
        review.value?.mappingId === settings.value?.mapping?.id &&
        review.value?.mappingRevision === settings.value?.mapping?.revision &&
        review.value?.dataSourceId === settings.value?.mapping?.dataSourceId,
    );
    const form = createForm(
      notionTaskValuesSchema,
      { title: "", notes: "", projectId: null, assigneeIds: [], dueDate: null },
      async (values) => {
        if (!canReview.peek()) return false;
        const mapping = settings.peek()!.mapping!;
        if (
          (!mapping.fields.project && values.projectId) ||
          (!mapping.fields.assignees && values.assigneeIds.length) ||
          (!mapping.fields.due && values.dueDate)
        ) {
          error.value =
            "The destination no longer supports these selected fields. Refresh and review again.";
          return false;
        }
        clearInvoice();
        review.value = {
          values: { ...values, assigneeIds: [...values.assigneeIds] },
          mappingId: mapping.id,
          mappingRevision: mapping.revision,
          dataSourceId: mapping.dataSourceId,
          destination: mapping.dataSourceName,
          retry: retry.peek() ? { ...retry.peek()! } : null,
        };
        error.value = null;
        return true;
      },
    );
    effect(() => {
      void form.fields.title.value;
      void form.fields.notes.value;
      void form.fields.projectId.value;
      void form.fields.assigneeIds.value;
      void form.fields.dueDate.value;
      editorRevision++;
    });
    const canUseInvoiceFacts = computed(
      () =>
        canReview.value &&
        !review.value &&
        context.value?.canAnalyzeInvoices === true &&
        invoiceStatus.value !== "loading",
    );
    const canLoadInvoiceFacts = computed(
      () =>
        canUseInvoiceFacts.value &&
        (invoiceAttempt.value === null ||
          (!invoiceUnconfirmed.value &&
            ["source_changed", "stale_evidence"].includes(invoiceFacts.value?.reason ?? ""))),
    );
    const canCheckInvoiceFacts = computed(
      () => canUseInvoiceFacts.value && invoiceAttempt.value !== null,
    );
    const canResumeInvoiceFacts = computed(
      () =>
        canCheckInvoiceFacts.value &&
        (invoiceUnconfirmed.value
          ? invoiceChecked.value
          : invoiceFacts.value?.state === "pending" || invoiceFacts.value?.state === "processing"),
    );
    function usableInvoice(value: MailInvoiceFacts | null) {
      return (
        value?.state === "ready" &&
        value.reason === null &&
        value.extractionId !== null &&
        value.revision !== null &&
        value.evidence !== null &&
        value.evidence.facts.confidence >= INVOICE_REVIEW_MIN_CONFIDENCE &&
        value.evidence.facts.pNull <= INVOICE_REVIEW_MAX_P_NULL
      );
    }
    const canApplyInvoiceFacts = computed(
      () => canUseInvoiceFacts.value && usableInvoice(invoiceFacts.value),
    );
    function invoiceDestination() {
      const value = settings.peek();
      return JSON.stringify([value?.available, value?.connection, value?.mapping]);
    }
    function invoiceCurrent(
      version: number,
      token: number,
      authority: string,
      destination: string,
    ) {
      return (
        current(version) &&
        token === invoiceVersion &&
        !invoiceController.signal.aborted &&
        context.peek()?.authorityKey === authority &&
        context.peek()?.canAnalyzeInvoices === true &&
        invoiceDestination() === destination &&
        !stale.peek() &&
        !review.peek()
      );
    }
    function checkInvoiceReceipt(value: MailInvoiceFacts, mailId: string, extractionId?: string) {
      if (
        value.mailId !== mailId ||
        (extractionId && value.extractionId !== extractionId) ||
        (value.evidence && value.evidence.binding.mailId !== mailId) ||
        (value.extractionId === null && value.revision !== null) ||
        (value.state === "ready" && !usableInvoice(value))
      )
        throw new Error(
          "Invoice facts did not match this message or its saved analysis. Check again.",
        );
    }
    async function runInvoiceFacts(kind: "load" | "check" | "resume") {
      if (
        !(kind === "load"
          ? canLoadInvoiceFacts.peek()
          : kind === "check"
            ? canCheckInvoiceFacts.peek()
            : canResumeInvoiceFacts.peek())
      )
        return false;
      const active = context.peek()!,
        version = epoch,
        token = ++invoiceVersion,
        destination = invoiceDestination(),
        attempt = kind === "load" ? { mailId: active.mailId } : { ...invoiceAttempt.peek()! },
        wasUnconfirmed = invoiceUnconfirmed.peek();
      invoiceAttempt.value = Object.freeze(attempt);
      invoiceStatus.value = "loading";
      invoiceError.value = null;
      invoiceChecked.value = false;
      let posting = false;
      try {
        let result: { facts: MailInvoiceFacts };
        if (kind === "resume") {
          posting = true;
          result = await api.call(requestMailInvoiceFacts, {
            params: { id: attempt.mailId },
            body: attempt.extractionId ? { extractionId: attempt.extractionId } : {},
            signal: invoiceController.signal,
          });
        } else {
          result = await api.call(getMailInvoiceFacts, {
            params: { id: attempt.mailId },
            query: attempt.extractionId ? { extractionId: attempt.extractionId } : {},
            signal: invoiceController.signal,
          });
          if (!invoiceCurrent(version, token, active.authorityKey, destination)) return false;
          checkInvoiceReceipt(result.facts, active.mailId, attempt.extractionId);
          if (
            kind === "load" &&
            result.facts.extractionId === null &&
            result.facts.reason === "missing_evidence"
          ) {
            posting = true;
            result = await api.call(requestMailInvoiceFacts, {
              params: { id: attempt.mailId },
              body: {},
              signal: invoiceController.signal,
            });
          }
        }
        if (!invoiceCurrent(version, token, active.authorityKey, destination)) return false;
        checkInvoiceReceipt(result.facts, active.mailId, attempt.extractionId);
        invoiceFacts.value = result.facts;
        invoiceAttempt.value = Object.freeze({
          mailId: attempt.mailId,
          ...(result.facts.extractionId ? { extractionId: result.facts.extractionId } : {}),
        });
        invoiceUnconfirmed.value =
          kind === "check" && wasUnconfirmed && result.facts.extractionId === null;
        invoiceChecked.value = kind === "check";
        invoiceStatus.value = "ready";
        return true;
      } catch (caught) {
        if (invoiceCurrent(version, token, active.authorityKey, destination)) {
          const definite =
            caught instanceof ApiError &&
            caught.status >= 400 &&
            caught.status < 500 &&
            caught.status !== 408;
          invoiceError.value =
            caught instanceof Error
              ? caught.message
              : "Invoice analysis could not be confirmed. Check its result.";
          invoiceStatus.value = "error";
          if (posting) invoiceUnconfirmed.value = !definite;
          if (kind === "check") invoiceChecked.value = true;
          if ((definite && posting) || (kind === "load" && !posting)) {
            invoiceAttempt.value = null;
            invoiceFacts.value = null;
          }
          clearDenied(caught);
        }
        return false;
      }
    }
    async function applyInvoiceFacts(target: "title" | "notes") {
      if (!canApplyInvoiceFacts.peek()) return false;
      const active = context.peek()!,
        snapshot = invoiceFacts.peek()!,
        version = epoch,
        token = ++invoiceVersion,
        destination = invoiceDestination(),
        edit = editorRevision,
        identity = JSON.stringify(snapshot),
        facts = snapshot.evidence!.facts,
        amount = `${facts.currency} ${invoiceTaskAmount(facts.amountMinor)}`,
        addition = `Invoice total: ${amount}\nAmount quote: ${facts.amountLiteral.text}\nCurrency quote: ${facts.currencyLiteral.text}`,
        notes = form.fields.notes.peek(),
        proposedNotes = notes ? `${notes}\n\n${addition}` : addition;
      if (target === "notes" && proposedNotes.length > 2000) {
        invoiceError.value =
          "The invoice notes would exceed 2,000 characters. Shorten your notes before appending.";
        return false;
      }
      invoiceStatus.value = "loading";
      invoiceError.value = null;
      try {
        const result = await api.call(getMailInvoiceFacts, {
          params: { id: active.mailId },
          query: { extractionId: snapshot.extractionId! },
          signal: invoiceController.signal,
        });
        if (!invoiceCurrent(version, token, active.authorityKey, destination)) return false;
        checkInvoiceReceipt(result.facts, active.mailId, snapshot.extractionId!);
        invoiceFacts.value = result.facts;
        invoiceStatus.value = "ready";
        if (editorRevision !== edit || !canReview.peek()) {
          invoiceError.value =
            "Task fields changed while checking the facts. Review them before applying again.";
          return false;
        }
        if (JSON.stringify(result.facts) !== identity || !usableInvoice(result.facts)) {
          invoiceError.value =
            "Invoice facts changed. Load and review the current evidence before applying.";
          return false;
        }
        if (target === "title") form.fields.title.value = `Review invoice for ${amount}`;
        else form.fields.notes.value = proposedNotes;
        return true;
      } catch (caught) {
        if (invoiceCurrent(version, token, active.authorityKey, destination)) {
          invoiceStatus.value = "error";
          invoiceError.value =
            caught instanceof Error
              ? caught.message
              : "Invoice facts could not be checked. Your task fields are unchanged.";
          clearDenied(caught);
        }
        return false;
      }
    }
    function clearDenied(caught: unknown) {
      if (!(caught instanceof ApiError) || ![401, 403, 404].includes(caught.status)) return;
      clearInvoice();
      settings.value = null;
      receipt.value = null;
      review.value = null;
      retry.value = null;
      projects.value = [];
      people.value = [];
      projectCursor.value = null;
      peopleCursor.value = null;
      projectsComplete.value = false;
      peopleComplete.value = false;
      form.reset({ cancelPending: true });
      stale.value = true;
    }
    function storageKey() {
      const active = context.peek();
      return active
        ? `task:${active.storageKey}:${settings.peek()?.mapping?.dataSourceId ?? "history"}`
        : null;
    }
    function retain(id: string) {
      const key = storageKey();
      if (!key) throw new Error("No current task context.");
      const raw = JSON.stringify(savedId.parse({ id }));
      store.write(key, raw);
      if (store.read(key) !== raw) throw new Error("Task recovery identity was not retained.");
    }
    function accept(value: NotionTaskReceipt, version: number) {
      if (!current(version)) return false;
      const active = context.peek()!,
        source = settings.peek()?.mapping?.dataSourceId;
      if (
        value.attempt.snapshot.sourceMailId !== active.mailId ||
        (source && value.attempt.snapshot.dataSourceId !== source)
      )
        throw new Error("Task receipt did not match the current source.");
      clearInvoice();
      receipt.value = value;
      unrecorded.value = false;
      retry.value = null;
      review.value = null;
      return true;
    }
    async function readMail(version: number) {
      if (!current(version)) return false;
      const dataSourceId = settings.peek()?.mapping?.dataSourceId;
      const result = await api.call(c.getMailNotionTask, {
        params: { id: context.peek()!.mailId },
        query: dataSourceId ? { dataSourceId } : {},
        signal: controller.signal,
      });
      if (!current(version)) return false;
      if (result.receipt) accept(result.receipt, version);
      else receipt.value = null;
      return true;
    }
    async function readAttempt(id: string, version: number) {
      const result = await api.call(c.getNotionTaskAttempt, {
        params: { id },
        signal: controller.signal,
      });
      if (!accept(result.receipt, version)) return false;
      // A retained UUID may refer to an attempt superseded on another device.
      // Display the canonical attempt rather than an obsolete refusal/snapshot.
      if (result.receipt.existing) await readMail(version);
      return current(version);
    }
    async function load(version: number) {
      const result = await api.call(c.getNotionSettings, { signal: controller.signal });
      if (!current(version)) return false;
      const before = settings.peek()?.mapping;
      if (settings.peek() && JSON.stringify(settings.peek()) !== JSON.stringify(result))
        clearInvoice();
      settings.value = result;
      if (
        before &&
        (before.id !== result.mapping?.id || before.revision !== result.mapping?.revision)
      ) {
        review.value = null;
        retry.value = null;
        form.fields.projectId.value = null;
        form.fields.assigneeIds.value = [];
        form.fields.dueDate.value = null;
        projects.value = [];
        people.value = [];
        projectCursor.value = null;
        peopleCursor.value = null;
        projectsComplete.value = false;
        peopleComplete.value = false;
        projectCursors.clear();
        peopleCursors.clear();
        notice.value = "Destination changed. Review project, assignees and due date again.";
      }
      let id: string | null = null;
      try {
        const raw = store.read(storageKey()!);
        if (raw && raw.length > 256) throw new Error("Invalid task identity.");
        id = raw ? savedId.parse(JSON.parse(raw)).id : null;
      } catch {
        error.value =
          "Saved task status could not be read. Refresh status before starting another task.";
        stale.value = true;
      }
      if (id) {
        try {
          await readAttempt(id, version);
        } catch (caught) {
          if (!current(version)) return false;
          if (!(caught instanceof ApiError && caught.status === 404)) throw caught;
          await readMail(version);
          if (current(version) && !receipt.peek()) {
            unrecorded.value = true;
            notice.value =
              "No journal is currently visible for the earlier request. Refresh status or explicitly start another review.";
          }
        }
      } else await readMail(version);
      if (!current(version)) return false;
      status.value = "ready";
      return true;
    }
    effect(() => {
      const active = context.value;
      clearInvoice();
      controller.abort();
      controller = new AbortController();
      const version = ++epoch;
      settings.value = null;
      receipt.value = null;
      review.value = null;
      retry.value = null;
      status.value = active ? "loading" : "idle";
      busy.value = false;
      stale.value = false;
      error.value = null;
      notice.value = "";
      unrecorded.value = false;
      projects.value = [];
      people.value = [];
      projectCursor.value = null;
      peopleCursor.value = null;
      projectsComplete.value = false;
      peopleComplete.value = false;
      projectCursors.clear();
      peopleCursors.clear();
      form.reset({ cancelPending: true });
      form.fields.title.value =
        active?.suggestedTask?.title ?? active?.subject.trim().slice(0, 200) ?? "";
      form.fields.notes.value = active?.suggestedTask?.notes ?? "";
      form.fields.dueDate.value = active?.suggestedTask?.dueDate ?? null;
      if (active)
        void load(version).catch((caught) => {
          if (current(version)) {
            clearDenied(caught);
            status.value = "error";
            error.value = failure(caught);
            stale.value = true;
          }
        });
      return () => {
        controller.abort();
        invoiceController.abort();
        invoiceVersion++;
      };
    });
    async function refresh() {
      if (!context.peek() || busy.peek()) return false;
      const version = epoch;
      busy.value = true;
      stale.value = false;
      error.value = null;
      try {
        return await load(version);
      } catch (caught) {
        if (current(version)) {
          clearDenied(caught);
          error.value = failure(caught);
          stale.value = true;
        }
        return false;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    async function choices(kind: "projects" | "assignees", more = false) {
      if (!destinationReady.peek()) return false;
      const version = epoch,
        mapping = settings.peek()!.mapping!,
        cursor = more ? (kind === "projects" ? projectCursor.peek() : peopleCursor.peek()) : null;
      if (more && !cursor) return false;
      busy.value = true;
      error.value = null;
      const seen = kind === "projects" ? projectCursors : peopleCursors;
      if (!more) seen.clear();
      try {
        const page = await api.call(c.getNotionTaskOptions, {
          query: {
            kind,
            mappingId: mapping.id,
            mappingRevision: mapping.revision,
            ...(cursor ? { cursor } : {}),
          },
          signal: controller.signal,
        });
        if (
          !current(version) ||
          settings.peek()?.mapping?.id !== mapping.id ||
          settings.peek()?.mapping?.revision !== mapping.revision
        )
          return false;
        if (page.nextCursor && seen.has(page.nextCursor))
          throw new Error("Repeated options cursor.");
        if (page.nextCursor) seen.add(page.nextCursor);
        const list = kind === "projects" ? projects : people,
          next = kind === "projects" ? projectCursor : peopleCursor,
          done = kind === "projects" ? projectsComplete : peopleComplete;
        const merged = new Map((more ? list.peek() : []).map((value) => [value.id, value]));
        for (const choice of page.choices) merged.set(choice.id, choice);
        const capped = merged.size > 1000;
        list.value = [...merged.values()].slice(0, 1000);
        next.value = capped ? null : page.nextCursor;
        done.value = !capped && page.complete;
        if (capped)
          notice.value = "The choice list is incomplete. Existing selections are retained.";
        return true;
      } catch (caught) {
        if (current(version)) {
          clearDenied(caught);
          error.value = failure(caught);
        }
        return false;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    async function recover(id: string, version: number, caught: unknown) {
      if (!current(version)) return false;
      try {
        return await readAttempt(id, version);
      } catch (readError) {
        if (!current(version)) return false;
        if (readError instanceof ApiError && readError.status === 404) {
          try {
            await readMail(version);
            if (current(version) && receipt.peek()) return true;
          } catch (canonicalError) {
            if (current(version)) clearDenied(canonicalError);
          }
          if (current(version)) unrecorded.value = true;
        }
        if (current(version)) {
          clearDenied(readError);
          stale.value = true;
          error.value = failure(caught);
        }
        return false;
      }
    }
    async function commit() {
      if (!canCommit.peek()) return false;
      const pending = review.peek()!,
        active = context.peek()!,
        version = epoch,
        id = newId();
      try {
        retain(id);
      } catch {
        error.value = "Task recovery could not be saved. No create request was started.";
        return false;
      }
      if (!current(version) || context.peek()?.authorityKey !== active.authorityKey) return false;
      busy.value = true;
      error.value = null;
      notice.value = "";
      const body = {
        ...pending.values,
        id,
        mappingId: pending.mappingId,
        mappingRevision: pending.mappingRevision,
      };
      try {
        const result = pending.retry
          ? await api.call(c.retryNotionTaskAttempt, {
              params: { id: pending.retry.id },
              body: { ...body, revision: pending.retry.revision },
              signal: controller.signal,
            })
          : await api.call(c.createMailNotionTask, {
              params: { id: active.mailId },
              body,
              signal: controller.signal,
            });
        if (!current(version)) return false;
        if (!result.receipt.existing && result.receipt.attempt.id !== id)
          throw new Error("Task receipt identity changed.");
        if (!accept(result.receipt, version)) return false;
        if (result.receipt.existing && !(await readMail(version))) return false;
        notice.value = result.receipt.existing
          ? "An existing task attempt was returned. Its recorded fields are shown."
          : "Task request recorded.";
        return true;
      } catch (caught) {
        return await recover(id, version, caught);
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    async function reconcile() {
      const before = receipt.peek();
      if (!ready.peek() || !before?.attempt.canReconcile) return false;
      const version = epoch;
      busy.value = true;
      error.value = null;
      try {
        const result = await api.call(c.reconcileNotionTaskAttempt, {
          params: { id: before.attempt.id },
          body: { revision: before.attempt.revision },
          signal: controller.signal,
        });
        if (!accept(result.receipt, version)) return false;
        return result.receipt.existing ? await readMail(version) : true;
      } catch (caught) {
        return await recover(before.attempt.id, version, caught);
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    function prepareRetry() {
      const before = receipt.peek(),
        mapping = settings.peek()?.mapping;
      if (
        !destinationReady.peek() ||
        !before?.attempt.canRetry ||
        before.taskState !== "open" ||
        mapping?.dataSourceId !== before.attempt.snapshot.dataSourceId
      )
        return false;
      const values = before.attempt.snapshot;
      form.fields.title.value = values.title;
      form.fields.notes.value = values.notes;
      form.fields.projectId.value = mapping.fields.project ? values.projectId : null;
      form.fields.assigneeIds.value = mapping.fields.assignees ? [...values.assigneeIds] : [];
      form.fields.dueDate.value = mapping.fields.due ? values.dueDate : null;
      retry.value = { id: before.attempt.id, revision: before.attempt.revision };
      review.value = null;
      return true;
    }
    function acknowledgeUnrecorded() {
      if (!ready.peek() || !unrecorded.peek()) return false;
      const key = storageKey();
      if (!key) return false;
      try {
        store.write(key, "");
        if (store.read(key)) throw new Error("Identity was not cleared.");
      } catch {
        error.value = "Task recovery could not be updated. Refresh status before continuing.";
        return false;
      }
      unrecorded.value = false;
      stale.value = false;
      review.value = null;
      notice.value =
        "Review again. The server will still return any existing task for this email and database.";
      return true;
    }
    return {
      settings,
      receipt,
      review,
      retry,
      status,
      busy,
      stale,
      error,
      notice,
      unrecorded,
      captureAssistanceEdit() {
        const version = epoch,
          edit = editorRevision;
        return () =>
          current(version) && editorRevision === edit && canReview.peek() && !review.peek();
      },
      assistanceEdited() {
        editorRevision++;
      },
      invoiceFacts,
      invoiceStatus,
      invoiceError,
      invoiceAttempt,
      invoiceUnconfirmed,
      canLoadInvoiceFacts,
      canCheckInvoiceFacts,
      canResumeInvoiceFacts,
      canApplyInvoiceFacts,
      loadInvoiceFacts: () => runInvoiceFacts("load"),
      checkInvoiceFacts: () => runInvoiceFacts("check"),
      resumeInvoiceFacts: () => runInvoiceFacts("resume"),
      useInvoiceTitle: () => applyInvoiceFacts("title"),
      appendInvoiceNotes: () => applyInvoiceFacts("notes"),
      projects,
      people,
      projectCursor,
      peopleCursor,
      projectsComplete,
      peopleComplete,
      form,
      ready,
      canReview,
      canCommit,
      destinationReady,
      showForm: computed(
        () =>
          Boolean(context.value) &&
          status.value === "ready" &&
          Boolean(settings.value?.available) &&
          settings.value?.connection?.state === "active" &&
          Boolean(settings.value?.mapping?.enabled) &&
          !unrecorded.value &&
          !review.value &&
          (!receipt.value || Boolean(retry.value)),
      ),
      refresh,
      choices,
      commit,
      reconcile,
      prepareRetry,
      acknowledgeUnrecorded,
      editReview: () => {
        if (!busy.peek()) review.value = null;
      },
      toggleAssignee: (id: string) => {
        if (!busy.peek() && !review.peek()) {
          const ids = form.fields.assigneeIds.peek();
          form.fields.assigneeIds.value = ids.includes(id)
            ? ids.filter((value) => value !== id)
            : ids.length < 20
              ? [...ids, id]
              : ids;
        }
      },
    };
  },
);
export type NotionTaskModel = InstanceType<typeof NotionTaskModel>;
