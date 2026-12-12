import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import {
  getMailInvoiceFacts,
  requestMailInvoiceFacts,
  type MailInvoiceFacts,
} from "../contracts/mail-invoice-facts.ts";
import { invoiceTaskAmount } from "./notion-task.ts";
import type { MailDetailsContext } from "./mail-details.ts";
export const InvoiceAssistanceModel = createModel(
  (api: ApiClient, context: ReadonlySignal<MailDetailsContext | null>) => {
    const receipt = signal<MailInvoiceFacts | null>(null),
      busy = signal(false),
      error = signal<string | null>(null),
      unconfirmed = signal(false),
      checked = signal(false);
    let epoch = 0,
      controller = new AbortController();
    effect(() => {
      void context.value?.key;
      void context.value?.mailId;
      epoch++;
      controller.abort();
      controller = new AbortController();
      receipt.value = null;
      busy.value = false;
      error.value = null;
      unconfirmed.value = false;
      checked.value = false;
      return () => {
        epoch++;
        controller.abort();
      };
    });
    const current = (version: number, key: string) =>
      epoch === version && !controller.signal.aborted && context.peek()?.key === key;
    async function load(analyze: boolean) {
      const scope = context.peek();
      if (!scope || busy.peek() || (analyze && unconfirmed.peek() && !checked.peek())) return false;
      const version = epoch;
      busy.value = true;
      error.value = null;
      try {
        let result = await api.call(getMailInvoiceFacts, {
          params: { id: scope.mailId },
          query: { extractionId: receipt.peek()?.extractionId ?? undefined },
          signal: controller.signal,
        });
        if (!current(version, scope.key)) return false;
        receipt.value = result.facts;
        checked.value = true;
        if (
          analyze &&
          (result.facts.reason === "missing_evidence" || result.facts.state === "pending")
        ) {
          unconfirmed.value = true;
          checked.value = false;
          result = await api.call(requestMailInvoiceFacts, {
            params: { id: scope.mailId },
            body: { extractionId: result.facts.extractionId ?? undefined },
            signal: controller.signal,
          });
          if (!current(version, scope.key)) return false;
          receipt.value = result.facts;
          checked.value = true;
          unconfirmed.value = false;
        } else if (
          result.facts.state === "ready" ||
          (result.facts.state === "unknown" && result.facts.reason !== "missing_evidence")
        )
          unconfirmed.value = false;
        return true;
      } catch (caught) {
        if (current(version, scope.key)) error.value = errorMessage(caught);
        return false;
      } finally {
        if (current(version, scope.key)) busy.value = false;
      }
    }
    return {
      receipt,
      busy,
      error,
      unconfirmed,
      canLoad: computed(
        () => !!context.value && !busy.value && (!unconfirmed.value || checked.value),
      ),
      load: () => load(true),
      check: () => load(false),
      async apply(
        mode: "title" | "notes",
        apply: (value: string) => boolean | void,
        editorCurrent: () => boolean,
      ) {
        const scope = context.peek(),
          frozen = receipt.peek();
        if (
          !scope ||
          busy.peek() ||
          unconfirmed.peek() ||
          frozen?.state !== "ready" ||
          !frozen.evidence ||
          !editorCurrent()
        )
          return false;
        const version = epoch;
        busy.value = true;
        error.value = null;
        try {
          const result = await api.call(getMailInvoiceFacts, {
            params: { id: scope.mailId },
            query: { extractionId: frozen.extractionId ?? undefined },
            signal: controller.signal,
          });
          if (!current(version, scope.key) || !editorCurrent()) return false;
          receipt.value = result.facts;
          if (JSON.stringify(frozen) !== JSON.stringify(result.facts) || !result.facts.evidence) {
            error.value = "Invoice facts changed. Review the current source first.";
            return false;
          }
          const facts = result.facts.evidence.facts,
            amount = `${facts.currency} ${invoiceTaskAmount(facts.amountMinor)}`;
          const accepted = apply(
            mode === "title"
              ? `Review invoice ${amount}`
              : `Invoice total: ${amount}\nSource: ${facts.context.text}`,
          );
          return accepted !== false;
        } catch (caught) {
          if (current(version, scope.key)) error.value = errorMessage(caught);
          return false;
        } finally {
          if (current(version, scope.key)) busy.value = false;
        }
      },
    };
  },
);
