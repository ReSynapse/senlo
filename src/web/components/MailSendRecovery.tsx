import { useComputed } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import type { Mail } from "../../core/contracts/mail.ts";
import type { SendAttempt } from "../../core/contracts/mail-send.ts";
import {
  needsSendCheck,
  sendAttemptLabel,
  type MailSendRecoveryModel,
} from "../../core/models/mail-send-recovery.ts";
import { Alert } from "./Alert.tsx";
import { ConfirmationDialog } from "./ConfirmationDialog.tsx";

/** Shown only while a send is unresolved; settled sends need no explanation. */
export function MailSendRecovery({
  model,
  message,
  canManage,
}: {
  model: MailSendRecoveryModel;
  message: Mail;
  canManage: boolean;
}) {
  // A held send (scheduled or in its undo window) has its own panel.
  const stuck =
    message.folder === "drafts" &&
    message.deliveryState !== "idle" &&
    message.deliveryState !== "scheduled";
  const open = useComputed(() => model.attempts.value.filter(needsSendCheck));
  return (
    <Show when={() => stuck || open.value.length > 0}>
      <section
        aria-label="Send check"
        class="my-4 flex min-w-0 flex-col items-start gap-2 rounded-card bg-bubble p-4 text-sm"
      >
        <strong>
          {message.deliveryState === "sending" ? "Still sending" : "Not sure this sent"}
        </strong>
        <p class="text-muted">
          {canManage
            ? "The draft stays locked so it can't go out twice."
            : "The draft stays locked so it can't go out twice. An owner or admin can sort it out."}
        </p>
        <Show when={model.error}>{(text) => <Alert>{text}</Alert>}</Show>
        <Show when={model.notice}>{(text) => <p role="status">{text}</p>}</Show>
        <For each={open}>
          {(row) => (
            <div class="flex min-w-0 flex-col gap-2">
              <p class="text-muted">
                {sendAttemptLabel(row.state)}
                {row.startedAt !== null
                  ? ` · ${new Date(row.startedAt).toLocaleString()}`
                  : " · time unknown"}
              </p>
              <Show when={() => canManage && (row.canReviewAccepted || row.canReviewNotAccepted)}>
                <div class="flex flex-wrap gap-2">
                  <Show when={() => row.canReviewAccepted}>
                    <button
                      class="secondary-button"
                      disabled={!model.canWrite.value}
                      onClick={() => model.requestReview(row, "accepted")}
                    >
                      It was sent
                    </button>
                  </Show>
                  <Show when={() => row.canReviewNotAccepted}>
                    <button
                      class="secondary-button"
                      disabled={!model.canWrite.value}
                      onClick={() => model.requestReview(row, "not_accepted")}
                    >
                      It wasn't sent
                    </button>
                  </Show>
                </div>
              </Show>
            </div>
          )}
        </For>
        <Show when={() => canManage && stuck && !message.activeSendAttemptId}>
          <button
            class="secondary-button"
            disabled={!model.canWrite.value}
            onClick={() => model.requestAdoption()}
          >
            Start review
          </button>
        </Show>
        <button
          class="text-button"
          disabled={model.busy.value}
          aria-busy={model.status.value === "loading" || undefined}
          onClick={() => void model.refresh()}
        >
          Check again
        </button>
        <Show when={model.review}>
          {(review) => (
            <ConfirmationDialog
              title={
                review.kind === "adopt"
                  ? "Start review"
                  : review.outcome === "accepted"
                    ? "Mark as sent"
                    : "Mark as not sent"
              }
              confirmLabel={
                review.kind === "adopt"
                  ? "Start review"
                  : review.outcome === "accepted"
                    ? "Mark as sent"
                    : "Mark as not sent"
              }
              tone="primary"
              busy={model.busy.value}
              disabled={!model.acknowledged.value || !model.canWrite.value}
              error={model.error.value}
              cancel={() => model.cancelReview()}
              confirm={() => void model.confirm()}
            >
              <p>
                {review.kind === "adopt"
                  ? "This only opens a review. Nothing is sent and the draft stays locked."
                  : review.outcome === "accepted"
                    ? "The message moves to Sent. Choose this only if your provider shows it went out."
                    : "The draft unlocks so you can edit it. Sending again is up to you."}
              </p>
              <Show<SendAttempt | null>
                when={() => (review.kind === "review" ? review.attempt : null)}
              >
                {(attempt) => (
                  <div class="min-w-0 [overflow-wrap:anywhere]">
                    <strong>{attempt.snapshot.subject || "No subject"}</strong>
                    <p>To: {attempt.snapshot.to || "None"}</p>
                    <Show when={() => Boolean(attempt.snapshot.cc)}>
                      <p>CC: {attempt.snapshot.cc}</p>
                    </Show>
                    <Show when={() => Boolean(attempt.snapshot.bcc)}>
                      <p>BCC: {attempt.snapshot.bcc}</p>
                    </Show>
                  </div>
                )}
              </Show>
              <label class="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={model.acknowledged.value}
                  onChange={(event) => {
                    model.acknowledged.value = event.currentTarget.checked;
                  }}
                />
                <span>
                  {review.kind === "adopt"
                    ? "I understand we still don't know if it sent."
                    : "I checked, and this is right."}
                </span>
              </label>
            </ConfirmationDialog>
          )}
        </Show>
      </section>
    </Show>
  );
}
