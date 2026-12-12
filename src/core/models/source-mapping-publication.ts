/** Explicit human publication workflow. Effects only fence context; durable
 * recovery, head reads, UUID allocation and publication are explicit actions. */
import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { type ApiClient, ApiError, errorMessage } from "../api/client.ts";
import { decodeImportMappingRecovery } from "../import-mapping-draft.ts";
import { hashImportMappingRoot } from "../import-mapping-manifest.ts";
import {
  importMappingVerificationReceipt,
  type ImportMappingVerificationReceipt,
} from "../contracts/import-mapping-verification.ts";
import {
  sourceMappingPublicationHead,
  type SourceMappingPublicationBinding,
  type SourceMappingPublicationReceipt,
} from "../contracts/source-mapping-publication.ts";
import { sourcePublicationReceipt } from "../contracts/mail-source-publication.ts";
import {
  inspectSourceMappingPublicationHead,
  SourceMappingPublicationIntentError,
  type SourceMappingPublicationIntentOptions,
} from "../source-mapping-publication-intent.ts";
import { type SourceMappingPublicationStorage } from "../source-mapping-publication-storage.ts";
import {
  readDurableSourceMappingPublication,
  saveDurableSourceMappingPublication,
  inspectDurableSourceMappingPublication,
  admitDurableSourceMappingPublication,
  abandonDurableSourceMappingPublication,
  type DurableSourceMappingPublication,
} from "../source-mapping-publication-durable.ts";

export interface SourceMappingPublicationAuthority {
  scope: string;
  key: string;
  canManage: boolean;
}
export interface SourceMappingPublicationSource {
  sourceJournalId: string;
  sourceRootSha256: string;
  mailboxId: string;
  planKey: string | null;
}
export interface SourceMappingPublicationReview {
  reference: string;
  verification: ImportMappingVerificationReceipt | null;
}
export interface SourceMappingPublicationPublishOptions extends SourceMappingPublicationIntentOptions {
  progress?(message: string): void;
}
export interface SourceMappingPublicationPorts {
  available: ReadonlySignal<boolean>;
  storage: SourceMappingPublicationStorage;
  newId(): string;
  publish(
    binding: SourceMappingPublicationBinding,
    options: SourceMappingPublicationPublishOptions,
  ): Promise<{ publication: ReturnType<typeof sourcePublicationReceipt.parse> }>;
}
function conflict(): never {
  throw new SourceMappingPublicationIntentError("conflict");
}
function invalid(): never {
  throw new SourceMappingPublicationIntentError("invalid");
}
function abort(): never {
  throw Object.assign(new Error("Source publication context changed or stopped."), {
    name: "AbortError",
  });
}
const sourceIdentity = sourceMappingPublicationHead.omit({ currentPublicationId: true }).strict();
export const SourceMappingPublicationModel = createModel(
  (
    api: ApiClient,
    ports: SourceMappingPublicationPorts,
    authority: ReadonlySignal<SourceMappingPublicationAuthority | null>,
    source: ReadonlySignal<SourceMappingPublicationSource | null>,
    review: ReadonlySignal<SourceMappingPublicationReview | null>,
  ) => {
    const durable = signal<DurableSourceMappingPublication | null>(null),
      receipt = signal<SourceMappingPublicationReceipt | null>(null),
      publication = signal<ReturnType<typeof sourcePublicationReceipt.parse> | null>(null),
      approved = signal(false),
      busy = signal(false),
      loaded = signal(false),
      error = signal<string | null>(null),
      notice = signal(""),
      progress = signal("");
    let closed = false,
      version = 0,
      active = "",
      approval: string | null = null,
      operation: { controller: AbortController; reviewSensitive: boolean } | null = null;
    const identity = () => {
        const owner = authority.peek(),
          selected = source.peek();
        return ports.available.peek() && owner?.canManage && selected
          ? JSON.stringify({ owner, selected })
          : "";
      },
      reviewIdentity = () => JSON.stringify(review.peek());
    const context = computed(() => {
      const owner = authority.value,
        selected = source.value;
      return ports.available.value && owner?.canManage && selected
        ? JSON.stringify({ owner, selected })
        : "";
    });
    function disapprove() {
      approval = null;
      approved.value = false;
    }
    function reset() {
      durable.value = null;
      receipt.value = null;
      publication.value = null;
      loaded.value = false;
      error.value = null;
      notice.value = "";
      progress.value = "";
      disapprove();
      busy.value = false;
    }
    effect(() => {
      const next = context.value;
      version++;
      operation?.controller.abort();
      operation = null;
      active = next;
      reset();
      return () => {
        version++;
        operation?.controller.abort();
      };
    });
    let previousReview = "";
    effect(() => {
      const next = JSON.stringify(review.value);
      if (next === previousReview) return;
      previousReview = next;
      disapprove();
      if (operation?.reviewSensitive) operation.controller.abort();
    });
    effect(() => () => {
      closed = true;
      version++;
      operation?.controller.abort();
      operation = null;
      active = "";
      reset();
    });
    function capture() {
      const owner = authority.peek(),
        selected = source.peek();
      if (
        !owner?.canManage ||
        !selected ||
        !ports.available.peek() ||
        !owner.key ||
        owner.key.length > 512 ||
        (selected.planKey !== null && (!selected.planKey || selected.planKey.length > 512))
      )
        invalid();
      const parsed = sourceIdentity.parse({
        sourceJournalId: selected.sourceJournalId,
        sourceRootSha256: selected.sourceRootSha256,
        mailboxId: selected.mailboxId,
      });
      return Object.freeze({ scope: owner.scope, ...parsed, planKey: selected.planKey });
    }
    function checkedReview(c: ReturnType<typeof capture>) {
      if (!c.planKey) invalid();
      const chosen = review.peek();
      if (!chosen) invalid();
      const reference = chosen.reference,
        decoded = decodeImportMappingRecovery(reference, c.scope),
        verified = importMappingVerificationReceipt.parse(chosen.verification),
        rootSha256 = hashImportMappingRoot(decoded.root);
      if (
        decoded.root.source.kind !== "source-v2" ||
        decoded.root.source.rootSha256 !== c.sourceRootSha256 ||
        verified.id !== decoded.draftId ||
        verified.sourceJournalId !== c.sourceJournalId ||
        verified.rootSha256 !== rootSha256 ||
        verified.state !== "verified" ||
        verified.phase !== "complete" ||
        verified.revision < 1 ||
        verified.sourceItems < 1 ||
        verified.catalogRecords !== decoded.root.catalog.records ||
        verified.ruleRecords !== decoded.root.rules.records
      )
        conflict();
      return Object.freeze({
        reference,
        mappingReviewId: decoded.draftId,
        mappingRootSha256: rootSha256,
        verifiedIndexRevision: verified.revision,
        sourceItems: verified.sourceItems,
      });
    }
    function match(
      value: DurableSourceMappingPublication,
      c: ReturnType<typeof capture>,
      r: ReturnType<typeof checkedReview>,
    ) {
      const b = value.binding;
      if (
        b.sourceJournalId !== c.sourceJournalId ||
        b.sourceRootSha256 !== c.sourceRootSha256 ||
        b.mailboxId !== c.mailboxId ||
        b.mappingReviewId !== r.mappingReviewId ||
        b.mappingRootSha256 !== r.mappingRootSha256 ||
        b.verifiedIndexRevision !== r.verifiedIndexRevision
      )
        conflict();
    }
    function approvalIdentity(value: DurableSourceMappingPublication) {
      const c = capture(),
        r = checkedReview(c);
      match(value, c, r);
      return JSON.stringify({
        context: identity(),
        reference: value.reference,
        review: reviewIdentity(),
        planKey: c.planKey,
      });
    }
    function adopt(value: DurableSourceMappingPublication | null) {
      if (durable.peek()?.reference !== value?.reference) {
        receipt.value = null;
        publication.value = null;
      }
      durable.value = value;
      loaded.value = true;
      disapprove();
    }
    async function run(
      work: (
        c: ReturnType<typeof capture>,
        options: SourceMappingPublicationIntentOptions,
        check: () => void,
      ) => Promise<boolean>,
      reviewSensitive = false,
    ) {
      if (closed || busy.peek() || !active || identity() !== active) return false;
      const v = version,
        key = active,
        reviewKey = reviewIdentity(),
        op = { controller: new AbortController(), reviewSensitive };
      operation = op;
      busy.value = true;
      error.value = null;
      notice.value = "";
      progress.value = "";
      const check = () => {
        if (
          closed ||
          version !== v ||
          active !== key ||
          identity() !== key ||
          op.controller.signal.aborted ||
          (reviewSensitive && reviewIdentity() !== reviewKey)
        ) {
          op.controller.abort();
          abort();
        }
      };
      const options = {
        signal: op.controller.signal,
        isCurrent: () => {
          try {
            check();
            return true;
          } catch {
            return false;
          }
        },
      };
      try {
        check();
        const result = await work(capture(), options, check);
        check();
        return result;
      } catch (caught) {
        if (!closed && version === v && identity() === key && !op.controller.signal.aborted)
          error.value = errorMessage(caught);
        return false;
      } finally {
        op.controller.abort();
        if (operation === op) {
          operation = null;
          busy.value = false;
        }
      }
    }
    async function currentSaved(
      c: ReturnType<typeof capture>,
      options: SourceMappingPublicationIntentOptions,
      check: () => void,
    ) {
      const value = await readDurableSourceMappingPublication(
        ports.storage,
        c.scope,
        c.sourceJournalId,
        options,
      );
      check();
      return value;
    }
    const canApprove = computed(() => {
        const key = context.value,
          selectedReview = review.value,
          value = durable.value,
          working = busy.value,
          observed = receipt.value,
          completed = publication.value;
        if (
          !key ||
          !selectedReview ||
          !value ||
          working ||
          observed?.current === false ||
          completed?.reconciled
        )
          return false;
        try {
          return !!approvalIdentity(value);
        } catch {
          return false;
        }
      }),
      canPublish = computed(() => approved.value && canApprove.value),
      canPrepareSuccessor = computed(() => {
        const key = context.value,
          selectedReview = review.value,
          working = busy.value,
          value = durable.value;
        if (!key || !selectedReview || working || !value?.admitted) return false;
        try {
          checkedReview(capture());
          return true;
        } catch {
          return false;
        }
      });
    return {
      durable,
      receipt,
      publication,
      approved,
      busy,
      loaded,
      error,
      notice,
      progress,
      canApprove,
      canPublish,
      canPrepareSuccessor,
      restore() {
        return run(async (c, options, check) => {
          const value = await currentSaved(c, options, check);
          check();
          adopt(value);
          notice.value = durable.peek()
            ? "Saved publication request restored. Recover this same request before importing."
            : "No saved publication request.";
          return true;
        });
      },
      prepare() {
        return run(async (c, options, check) => {
          const existing = await currentSaved(c, options, check);
          check();
          if (existing) {
            adopt(existing);
            notice.value =
              "Existing publication request retained. Recover it or explicitly prepare a successor after admission.";
            return true;
          }
          const r = checkedReview(c),
            head = await inspectSourceMappingPublicationHead(
              api,
              {
                sourceJournalId: c.sourceJournalId,
                sourceRootSha256: c.sourceRootSha256,
                mailboxId: c.mailboxId,
              },
              options,
            );
          check();
          const binding: SourceMappingPublicationBinding = {
            publicationId: ports.newId(),
            sourceJournalId: c.sourceJournalId,
            sourceRootSha256: c.sourceRootSha256,
            mailboxId: c.mailboxId,
            mappingReviewId: r.mappingReviewId,
            mappingRootSha256: r.mappingRootSha256,
            verifiedIndexRevision: r.verifiedIndexRevision,
            predecessorPublicationId: head.currentPublicationId,
          };
          const saved = await saveDurableSourceMappingPublication(
            ports.storage,
            c.scope,
            binding,
            null,
            options,
          );
          check();
          adopt(saved);
          notice.value =
            "Publication request saved. Review and approve this exact request before importing.";
          return true;
        }, true);
      },
      prepareSuccessor() {
        return run(async (c, options, check) => {
          const existing = await currentSaved(c, options, check);
          check();
          if (!existing?.admitted) conflict();
          const r = checkedReview(c),
            head = await inspectSourceMappingPublicationHead(
              api,
              {
                sourceJournalId: c.sourceJournalId,
                sourceRootSha256: c.sourceRootSha256,
                mailboxId: c.mailboxId,
              },
              options,
            );
          check();
          const binding: SourceMappingPublicationBinding = {
            publicationId: ports.newId(),
            sourceJournalId: c.sourceJournalId,
            sourceRootSha256: c.sourceRootSha256,
            mailboxId: c.mailboxId,
            mappingReviewId: r.mappingReviewId,
            mappingRootSha256: r.mappingRootSha256,
            verifiedIndexRevision: r.verifiedIndexRevision,
            predecessorPublicationId: head.currentPublicationId,
          };
          const saved = await saveDurableSourceMappingPublication(
            ports.storage,
            c.scope,
            binding,
            existing.reference,
            options,
          );
          check();
          adopt(saved);
          notice.value =
            "Successor request saved against the current publication head. Review it before importing.";
          return true;
        }, true);
      },
      inspect() {
        return run(async (c, options, check) => {
          const value = await currentSaved(c, options, check);
          check();
          adopt(value);
          if (!value) return true;
          const observed = await inspectDurableSourceMappingPublication(
            api,
            ports.storage,
            { scope: c.scope, sourceJournalId: c.sourceJournalId, reference: value.reference },
            options,
          );
          check();
          receipt.value = observed;
          notice.value = observed
            ? observed.current
              ? "Current publication receipt read."
              : "Historical publication receipt read. It cannot reactivate this request."
            : "Admission is unconfirmed. Keep this same request.";
          return true;
        });
      },
      confirmReceipt() {
        return run(async (c, options, check) => {
          const value = await currentSaved(c, options, check);
          check();
          adopt(value);
          if (!value) return true;
          const observed = await inspectDurableSourceMappingPublication(
            api,
            ports.storage,
            { scope: c.scope, sourceJournalId: c.sourceJournalId, reference: value.reference },
            options,
          );
          check();
          if (!observed) {
            receipt.value = null;
            notice.value = "No admission receipt found. This request remains pending.";
            return true;
          }
          if (!(await ports.storage.recordAdmission(c.scope, value.reference, observed)))
            conflict();
          check();
          const confirmed = await currentSaved(c, options, check);
          check();
          if (!confirmed || confirmed.reference !== value.reference || !confirmed.admitted)
            conflict();
          adopt(confirmed);
          receipt.value = observed;
          notice.value = "Exact admission receipt confirmed. Server history is preserved.";
          return true;
        });
      },
      abandon() {
        const reference = durable.peek()?.reference;
        disapprove();
        if (!loaded.peek() || !reference) return Promise.resolve(false);
        return run(async (c, options, check) => {
          const value = await currentSaved(c, options, check);
          check();
          if (value && value.reference !== reference) conflict();
          if (value) adopt(value);
          const result = await abandonDurableSourceMappingPublication(
            api,
            ports.storage,
            { scope: c.scope, sourceJournalId: c.sourceJournalId, reference },
            options,
          );
          check();
          if (result.outcome === "admitted") {
            const confirmed = await currentSaved(c, options, check);
            check();
            if (!confirmed || confirmed.reference !== reference || !confirmed.admitted) conflict();
            adopt(confirmed);
            receipt.value = result.publication;
            notice.value =
              "This request was admitted and remains saved. Prepare a reviewed successor to start again.";
          } else {
            adopt(null);
            notice.value = "This request is permanently fenced. Prepare a new request when ready.";
          }
          return true;
        });
      },
      approve() {
        if (!canApprove.peek()) return false;
        const value = durable.peek()!;
        approval = approvalIdentity(value);
        approved.value = true;
        return true;
      },
      publish() {
        if (!approved.peek() || !canPublish.peek() || !durable.peek())
          return Promise.resolve(false);
        const expected = approval,
          reference = durable.peek()!.reference;
        disapprove();
        return run(async (c, options, check) => {
          const value = await currentSaved(c, options, check);
          check();
          if (!value || value.reference !== reference || approvalIdentity(value) !== expected)
            conflict();
          const r = checkedReview(c);
          match(value, c, r);
          const observed = await admitDurableSourceMappingPublication(
            api,
            ports.storage,
            { scope: c.scope, sourceJournalId: c.sourceJournalId, reference },
            options,
          );
          check();
          const admitted = await currentSaved(c, options, check);
          check();
          if (!admitted || admitted.reference !== reference || !admitted.admitted) conflict();
          durable.value = admitted;
          receipt.value = observed;
          if (!observed.current)
            throw new ApiError(
              409,
              "historical_publication",
              "This publication was superseded. Prepare a reviewed successor for remaining mail.",
            );
          const result = await ports.publish(
            { ...value.binding },
            {
              ...options,
              progress(message) {
                check();
                progress.value = message.slice(0, 512);
              },
            },
          );
          check();
          const completed = sourcePublicationReceipt.parse(result.publication);
          if (
            completed.id !== value.binding.publicationId ||
            completed.mailboxId !== c.mailboxId ||
            completed.state !== "complete" ||
            !completed.reconciled ||
            completed.totalCount !== r.sourceItems
          )
            conflict();
          const final = await currentSaved(c, options, check);
          check();
          if (!final || final.reference !== reference || !final.admitted) conflict();
          publication.value = Object.freeze(completed);
          notice.value = "Mapped import completed and reconciled.";
          return true;
        }, true);
      },
    };
  },
);
export type SourceMappingPublicationModel = InstanceType<typeof SourceMappingPublicationModel>;
