import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import type { Mail } from "../contracts/mail.ts";
import type { MailModel } from "./mail.ts";

export type MailErasureReview = {
  workspaceId: string;
  context: string;
} & ({ kind: "message"; id: string; subject: string } | { kind: "trash" | "spam" });

/** A destructive review belongs to one uninterrupted account/workspace authority. */
export const MailErasureReviewModel = createModel(
  (
    mail: MailModel,
    context: ReadonlySignal<string | null>,
    workspaceId: ReadonlySignal<string | null>,
  ) => {
    const review = signal<MailErasureReview | null>(null);
    const invalidate = () => {
      if (review.peek()) {
        mail.notice.value = "";
        mail.error.value = null;
      }
      review.value = null;
    };
    effect(() => {
      void context.value;
      void workspaceId.value;
      invalidate();
      return invalidate;
    });
    function begin(
      choice: { kind: "trash" | "spam" } | { kind: "message"; id: string; subject: string },
    ) {
      const key = context.peek(),
        workspace = workspaceId.peek();
      if (!key || !workspace || mail.status.peek() !== "ready" || mail.busy.peek()) return;
      mail.error.value = null;
      review.value = { ...choice, context: key, workspaceId: workspace };
    }
    return {
      review,
      messageReview: computed(() => (review.value?.kind === "message" ? review.value : null)),
      trashReview: computed(() => (review.value?.kind === "trash" ? review.value : null)),
      /** Empty trash or Empty spam: one review names the folder it empties. */
      folderReview: computed(() =>
        review.value && review.value.kind !== "message" ? review.value : null,
      ),
      message: (message: Pick<Mail, "id" | "subject">) =>
        begin({ kind: "message", id: message.id, subject: message.subject }),
      trash: () => begin({ kind: "trash" }),
      spam: () => begin({ kind: "spam" }),
      close() {
        if (!mail.busy.peek()) review.value = null;
      },
      async confirm(target: MailErasureReview) {
        const current = () =>
          review.peek() === target &&
          context.peek() === target.context &&
          workspaceId.peek() === target.workspaceId;
        if (!current()) return false;
        const ok =
          target.kind === "message"
            ? await mail.deleteForever(target.id, current)
            : target.kind === "trash"
              ? await mail.emptyTrash(target.workspaceId, current)
              : await mail.emptySpam(target.workspaceId, current);
        const accepted = ok && current();
        if (accepted) review.value = null;
        return accepted;
      },
    };
  },
);
export type MailErasureReviewModel = InstanceType<typeof MailErasureReviewModel>;
