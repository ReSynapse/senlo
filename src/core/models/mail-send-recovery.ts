import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import { getMail, type Mail } from "../contracts/mail.ts";
import * as c from "../contracts/mail-send.ts";

export function sendAttemptLabel(state: c.SendAttempt["state"]) {
  return {
    sending: "Still sending",
    unknown: "Not confirmed",
    accepted: "Sent",
    not_accepted: "Not sent",
    conflict: "Mixed results",
  }[state];
}

/** Attempts that still need a person; settled sends stay out of the reader. */
export function needsSendCheck(attempt: c.SendAttempt) {
  return (
    attempt.state === "sending" ||
    attempt.state === "unknown" ||
    attempt.state === "conflict" ||
    attempt.canReviewAccepted ||
    attempt.canReviewNotAccepted
  );
}
type Review =
  | { kind: "adopt"; mailId: string }
  | { kind: "review"; attempt: c.SendAttempt; outcome: "accepted" | "not_accepted" };

/** Human review only. Refreshing and lease expiry never dispatch mail. */
export const MailSendRecoveryModel = createModel(
  (
    api: ApiClient,
    context: ReadonlySignal<string | null>,
    message: ReadonlySignal<Mail | null>,
    canManage: ReadonlySignal<boolean>,
    newId: () => string,
    applyMessage: (message: Mail) => void,
  ) => {
    const attempts = signal<c.SendAttempt[]>([]),
      nextCursor = signal<string | null>(null),
      status = signal<"idle" | "loading" | "ready" | "error">("idle"),
      busy = signal(false),
      stale = signal(false),
      error = signal<string | null>(null),
      notice = signal("");
    const review = signal<Review | null>(null),
      acknowledged = signal(false);
    const scope = computed(() => {
      const key = context.value,
        current = message.value,
        admin = canManage.value;
      return key &&
        current &&
        (current.activeSendAttemptId ||
          current.folder === "drafts" ||
          current.originFolder === "drafts")
        ? `${key}:${current.id}:${current.activeSendAttemptId ?? ""}:${admin}`
        : null;
    });
    let generation = 0,
      controller = new AbortController(),
      adoptionIntent: string | null = null,
      // A confirmed review may move the same message to a new scope; keep its receipt.
      carried: { scope: string; mailId: string; notice: string } | null = null;
    const canWrite = computed(
      () =>
        Boolean(scope.value) &&
        canManage.value &&
        status.value === "ready" &&
        !busy.value &&
        !stale.value,
    );
    const current = (version: number) => version === generation && !controller.signal.aborted;
    const upsert = (row: c.SendAttempt) => {
      attempts.value = [row, ...attempts.peek().filter((item) => item.id !== row.id)];
    };
    function cancelReview() {
      if (busy.peek()) return;
      review.value = null;
      acknowledged.value = false;
    }
    async function refresh(more = false) {
      const selected = message.peek();
      if (!scope.peek() || !selected || busy.peek()) return false;
      const version = generation;
      busy.value = true;
      if (!more) status.value = "loading";
      error.value = null;
      review.value = null;
      acknowledged.value = false;
      try {
        const [page, read] = await Promise.all([
          api.call(c.listSendAttempts, {
            params: { id: selected.id },
            query: more && nextCursor.peek() ? { cursor: nextCursor.peek()! } : {},
            signal: controller.signal,
          }),
          api.call(getMail, { params: { id: selected.id }, signal: controller.signal }),
        ]);
        if (!current(version)) return false;
        if (read.message.id !== selected.id) throw new Error("Mismatched delivery source");
        const rows = more ? [...attempts.peek()] : [];
        for (const row of page.attempts) {
          if (row.mailId !== selected.id) throw new Error("Mismatched attempt history");
          const index = rows.findIndex((old) => old.id === row.id);
          if (index < 0) rows.push(row);
          else rows[index] = row;
        }
        // The active attempt remains visible even when older history needs paging.
        if (
          read.message.activeSendAttemptId &&
          !rows.some((row) => row.id === read.message.activeSendAttemptId)
        ) {
          const active = await api.call(c.getSendAttempt, {
            params: { id: read.message.activeSendAttemptId },
            signal: controller.signal,
          });
          if (!current(version)) return false;
          if (active.attempt.mailId !== selected.id) throw new Error("Mismatched active attempt");
          rows.unshift(active.attempt);
        }
        attempts.value = rows;
        nextCursor.value = page.nextCursor;
        stale.value = false;
        status.value = "ready";
        adoptionIntent = null;
        // A lost review receipt must reconcile the retained copy too, including
        // an unlocked draft or Sent transition. Scope invalidation can run here.
        applyMessage(read.message);
        return true;
      } catch (caught) {
        if (current(version)) {
          error.value = errorMessage(caught);
          status.value = "error";
        }
        return false;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    effect(() => {
      const key = scope.value;
      generation++;
      controller.abort();
      controller = new AbortController();
      attempts.value = [];
      nextCursor.value = null;
      busy.value = false;
      stale.value = false;
      status.value = "idle";
      error.value = null;
      notice.value =
        carried && carried.scope !== key && message.peek()?.id === carried.mailId
          ? carried.notice
          : "";
      carried = null;
      review.value = null;
      acknowledged.value = false;
      adoptionIntent = null;
      if (key) void refresh();
    });
    effect(() => () => {
      generation++;
      controller.abort();
    });
    return {
      attempts,
      nextCursor,
      status,
      busy,
      stale,
      error,
      notice,
      review,
      acknowledged,
      canWrite,
      refresh,
      more: () => (nextCursor.peek() ? refresh(true) : Promise.resolve(false)),
      cancelReview,
      requestReview(row: c.SendAttempt, outcome: "accepted" | "not_accepted") {
        const actual = attempts.peek().find((item) => item.id === row.id);
        if (
          !canWrite.peek() ||
          !actual ||
          actual.revision !== row.revision ||
          !(outcome === "accepted" ? actual.canReviewAccepted : actual.canReviewNotAccepted)
        )
          return false;
        review.value = { kind: "review", attempt: actual, outcome };
        acknowledged.value = false;
        return true;
      },
      requestAdoption() {
        const selected = message.peek();
        if (
          !canWrite.peek() ||
          !selected ||
          selected.folder !== "drafts" ||
          selected.deliveryState === "idle" ||
          selected.activeSendAttemptId
        )
          return false;
        review.value = { kind: "adopt", mailId: selected.id };
        acknowledged.value = false;
        return true;
      },
      async confirm() {
        const action = review.peek(),
          selected = message.peek();
        if (!canWrite.peek() || !acknowledged.peek() || !action || !selected) return false;
        const version = generation;
        busy.value = true;
        error.value = null;
        notice.value = "";
        carried = null;
        try {
          if (action.kind === "review") {
            const latest = attempts.peek().find((row) => row.id === action.attempt.id);
            if (!latest || latest.revision !== action.attempt.revision)
              throw new Error("Attempt changed before review");
          }
          const result =
            action.kind === "adopt"
              ? await api.call(c.adoptUnknownSendAttempt, {
                  params: { id: action.mailId },
                  body: { intentId: (adoptionIntent ??= newId()) },
                  signal: controller.signal,
                })
              : await api.call(c.reviewSendAttempt, {
                  params: { id: action.attempt.id },
                  body: { revision: action.attempt.revision, outcome: action.outcome },
                  signal: controller.signal,
                });
          if (!current(version)) return false;
          if (
            result.attempt.mailId !== selected.id ||
            (result.message && result.message.id !== selected.id)
          )
            throw new Error("Mismatched review receipt");
          upsert(result.attempt);
          review.value = null;
          acknowledged.value = false;
          notice.value =
            action.kind === "adopt"
              ? "Ready to review."
              : action.outcome === "accepted"
                ? "Marked as sent."
                : "Non-acceptance recorded. The draft is editable again.";
          // Updating the selected mail may invalidate this scope. Apply last.
          carried = { scope: scope.peek() ?? "", mailId: selected.id, notice: notice.peek() };
          if (result.message) applyMessage(result.message);
          return true;
        } catch (caught) {
          if (current(version)) {
            error.value = errorMessage(caught);
            stale.value = true;
            review.value = null;
            acknowledged.value = false;
            notice.value = "Check again before choosing another outcome.";
          }
          return false;
        } finally {
          if (current(version)) busy.value = false;
        }
      },
    };
  },
);
export type MailSendRecoveryModel = InstanceType<typeof MailSendRecoveryModel>;
