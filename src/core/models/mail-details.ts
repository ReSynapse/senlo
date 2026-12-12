import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import {
  getMailDetails,
  requestMailDetails,
  type DetailName,
  type MailDetailsReceipt,
} from "../contracts/mail-details.ts";
import { usableDetail } from "../mail-details.ts";

export interface MailDetailsContext {
  key: string;
  mailId: string;
}
/** Source/authority-bound review. Reads never dispatch; an uncertain POST must be checked before resuming. */
export const MailDetailsModel = createModel(
  (api: ApiClient, context: ReadonlySignal<MailDetailsContext | null>) => {
    const receipt = signal<MailDetailsReceipt | null>(null),
      busy = signal(false),
      error = signal<string | null>(null),
      unconfirmed = signal(false),
      checked = signal(false),
      notice = signal("");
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
      notice.value = "";
      return () => {
        epoch++;
        controller.abort();
      };
    });
    const current = (version: number, key: string) =>
      version === epoch && !controller.signal.aborted && context.peek()?.key === key;
    async function read(post: boolean) {
      const scope = context.peek();
      if (!scope || busy.peek() || (post && unconfirmed.peek() && !checked.peek())) return false;
      const version = epoch;
      busy.value = true;
      error.value = null;
      notice.value = "";
      let posted = false;
      try {
        const selected = receipt.peek()?.extractionId ?? undefined;
        let result = await api.call(getMailDetails, {
          params: { id: scope.mailId },
          query: { extractionId: selected },
          signal: controller.signal,
        });
        if (!current(version, scope.key)) return false;
        receipt.value = result.facts;
        checked.value = true;
        if (
          post &&
          (result.facts.reason === "missing_evidence" || result.facts.state === "pending")
        ) {
          posted = true;
          unconfirmed.value = true;
          checked.value = false;
          result = await api.call(requestMailDetails, {
            params: { id: scope.mailId },
            body: { extractionId: result.facts.extractionId ?? undefined },
            signal: controller.signal,
          });
          if (!current(version, scope.key)) return false;
          receipt.value = result.facts;
          unconfirmed.value = false;
          checked.value = true;
        } else if (
          result.facts.state === "ready" ||
          (result.facts.state === "unknown" && result.facts.reason !== "missing_evidence")
        )
          unconfirmed.value = false;
        return true;
      } catch (caught) {
        if (current(version, scope.key)) {
          error.value = errorMessage(caught);
          if (posted) {
            unconfirmed.value = true;
            checked.value = false;
          }
        }
        return false;
      } finally {
        if (current(version, scope.key)) busy.value = false;
      }
    }
    return {
      receipt,
      busy,
      error,
      notice,
      unconfirmed,
      canLoad: computed(
        () => !!context.value && !busy.value && (!unconfirmed.value || checked.value),
      ),
      load: () => read(true),
      check: () => read(false),
      async apply(
        name: DetailName,
        apply: (value: string) => boolean | void,
        editorCurrent: () => boolean = () => true,
      ) {
        const scope = context.peek(),
          frozen = receipt.peek();
        if (
          !scope ||
          busy.peek() ||
          unconfirmed.peek() ||
          frozen?.state !== "ready" ||
          !usableDetail(frozen.evidence?.facts[name]) ||
          !editorCurrent()
        )
          return false;
        const version = epoch;
        busy.value = true;
        error.value = null;
        try {
          const result = await api.call(getMailDetails, {
            params: { id: scope.mailId },
            query: { extractionId: frozen.extractionId ?? undefined },
            signal: controller.signal,
          });
          if (!current(version, scope.key) || !editorCurrent()) return false;
          receipt.value = result.facts;
          if (
            JSON.stringify(result.facts) !== JSON.stringify(frozen) ||
            !usableDetail(result.facts.evidence?.facts[name])
          ) {
            error.value = "The source facts changed. Review the current result before applying it.";
            return false;
          }
          if (apply(result.facts.evidence!.facts[name]!.value) === false) return false;
          notice.value = "Applied to this form. Review before saving.";
          return true;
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
export type MailDetailsModel = InstanceType<typeof MailDetailsModel>;
