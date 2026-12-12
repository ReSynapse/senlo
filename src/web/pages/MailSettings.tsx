import { useComputed, useModel } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { useContext, useId } from "preact/hooks";
import {
  AUTO_REPLY_BODY_MAX_LENGTH,
  AUTO_REPLY_SUBJECT_MAX_LENGTH,
  AUTO_REPLY_WINDOW_DAYS,
  SIGNATURE_MAX_LENGTH,
} from "../../core/contracts/mailbox-settings.ts";
import { MailboxSettingsModel } from "../../core/models/mailbox-settings.ts";
import { Alert } from "../components/Alert.tsx";
import { BlockedSenders } from "../components/BlockedSenders.tsx";
import { FeedbackToast } from "../components/FeedbackToast.tsx";
import { Button } from "../components/Button.tsx";
import { Loading } from "../components/Loading.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { autoReplyClock } from "../lib/auto-reply-clock.ts";
import { useRefreshOnReturn } from "../lib/use-refresh-on-return.ts";
import { WorkspaceShell } from "../lib/workspace-shell.ts";
import { useServices } from "../services.ts";

const fieldClass =
  "w-full rounded-control border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-muted disabled:opacity-60";

/** Keep save errors beside the controls that can recover from them. */
function Outcome({ model, of }: { model: MailboxSettingsModel; of: "signature" | "auto-reply" }) {
  return (
    <Show when={() => model.outcomeOf.value === of}>
      <Show when={model.saveError}>{(message) => <Alert>{message}</Alert>}</Show>
    </Show>
  );
}

/** Signature and automatic reply for each of the workspace's addresses (ADRs 0231, 0232). */
export function MailSettings() {
  const { api, session, organizations } = useServices();
  const shell = useContext(WorkspaceShell);
  const context = useComputed(() => {
    const user = session.user.value?.id,
      org = organizations.activeId.value,
      role = organizations.myRole.value,
      settled =
        session.status.value === "signed-in" &&
        !session.pending.value &&
        organizations.status.value === "ready" &&
        !organizations.switching.value;
    return user && org && role && settled ? `${user}:${org}:${role}` : null;
  });
  const model = useModel(
    () =>
      new MailboxSettingsModel(api, context, autoReplyClock, (id, signature, logo) =>
        shell?.signatureSaved(id, signature, logo),
      ),
  );
  // A return reloads only an untouched page; edits wait for Save or Reload.
  useRefreshOnReturn(
    () => model.load({ quiet: true }),
    () => model.status.peek() === "ready" && !model.busy.peek() && !model.dirty.peek(),
  );
  const prefix = useId();
  const locked = useComputed(
    () => !model.selected.value?.canEdit || Boolean(model.busy.value) || model.stale.value,
  );
  const zone = useComputed(
    () => model.selected.value?.autoReply.timezone || autoReplyClock.timezone(),
  );
  return (
    <div class="flex min-w-0 flex-col gap-6">
      <FeedbackToast message={model.notice} empty="" />
      <PageHeader
        title="Mail settings"
        description="Your signature, the reply people get while you are away, and blocked senders."
      />
      <Show when={() => model.status.value === "loading" || model.status.value === "idle"}>
        <Loading label="Loading settings" />
      </Show>
      <Show when={() => model.status.value === "error"}>
        <div class="flex flex-col items-start gap-3">
          <Alert>{model.error.value || "Settings could not be loaded."}</Alert>
          <Button variant="secondary" onClick={() => void model.load()}>
            Try again
          </Button>
        </div>
      </Show>
      <Show when={() => model.status.value === "ready" && model.mailboxes.value.length === 0}>
        <p role="status" class="text-sm text-muted">
          You don't have an address yet. Add one under Domains first.
        </p>
      </Show>
      <Show when={() => model.status.value === "ready"}>
        <Show when={model.draft}>
          {(draft) => (
            <>
              <Show when={() => model.mailboxes.value.length > 1}>
                <div class="flex max-w-md flex-col gap-1.5">
                  <label for={`${prefix}-address`} class="text-sm font-medium">
                    Address
                  </label>
                  <select
                    id={`${prefix}-address`}
                    class="field-select"
                    value={model.selectedId.value}
                    disabled={Boolean(model.busy.value) || model.dirty.value}
                    onChange={(event) => model.choose(event.currentTarget.value)}
                  >
                    <For each={model.mailboxes}>
                      {(box) => <option value={box.mailboxId}>{box.address}</option>}
                    </For>
                  </select>
                  <p class={`text-sm text-muted ${model.dirty.value ? "" : "invisible"}`}>
                    Save or reload before choosing another address.
                  </p>
                </div>
              </Show>
              <Show when={() => model.mailboxes.value.length === 1}>
                <p class="text-sm text-muted">For {model.selected.value?.address}</p>
              </Show>
              <Show when={() => model.selected.value?.canEdit === false}>
                <p role="status" class="text-sm text-muted">
                  These settings can't be changed from this account.
                </p>
              </Show>
              <Show when={model.stale}>
                <div class="flex flex-col items-start gap-3">
                  <p role="status" class="text-sm text-muted">
                    These settings may have changed. Reload them before saving again; your unsaved
                    text is replaced by the saved version.
                  </p>
                  <Button variant="secondary" onClick={() => void model.reload()}>
                    Reload settings
                  </Button>
                </div>
              </Show>
              <section class="flex flex-col gap-4 border-t border-line pt-5">
                <form
                  class="flex flex-col gap-4"
                  aria-label="Signature"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void model.saveSignature();
                  }}
                >
                  <h2 class="text-base font-semibold">Signature</h2>
                  <div class="flex flex-col gap-1.5">
                    <textarea
                      id={`${prefix}-signature`}
                      aria-label="Signature text"
                      class={fieldClass}
                      rows={4}
                      maxLength={SIGNATURE_MAX_LENGTH}
                      value={draft.signature}
                      disabled={locked.value}
                      aria-describedby={`${prefix}-signature-help`}
                      onInput={(event) => model.update({ signature: event.currentTarget.value })}
                    />
                    <p id={`${prefix}-signature-help`} class="text-sm text-muted">
                      Added under new messages and replies. You can edit it in each message.
                    </p>
                  </div>
                  <div class="flex flex-col gap-1.5">
                    <label for={`${prefix}-signature-logo`} class="text-sm font-medium">
                      Logo image URL
                    </label>
                    <input
                      id={`${prefix}-signature-logo`}
                      type="url"
                      value={draft.signatureLogoUrl}
                      disabled={locked.value}
                      class={fieldClass}
                      maxLength={2048}
                      aria-describedby={`${prefix}-signature-logo-help`}
                      onInput={(event) =>
                        model.update({ signatureLogoUrl: event.currentTarget.value })
                      }
                    />
                    <p id={`${prefix}-signature-logo-help`} class="text-sm text-muted">
                      Optional HTTPS image for new signed messages. Recipients may block remote
                      images.
                    </p>
                  </div>
                  <Outcome model={model} of="signature" />
                  <div>
                    <Button
                      type="submit"
                      busy={model.busy.value === "signature"}
                      disabled={locked.value || !model.signatureDirty.value}
                    >
                      Save signature
                    </Button>
                  </div>
                </form>
              </section>
              <section class="flex flex-col gap-4 border-t border-line pt-5">
                <form
                  class="flex flex-col gap-4"
                  aria-label="Automatic reply"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void model.saveAutoReply();
                  }}
                >
                  <div class="flex flex-wrap items-center justify-between gap-3">
                    <h2 class="text-base font-semibold">Automatic reply</h2>
                    <Show when={() => model.selected.value?.autoReply.enabled}>
                      <span class="text-sm text-muted" data-testid="auto-reply-state">
                        {model.selected.value?.autoReply.active
                          ? "On now"
                          : "On, outside its dates"}
                      </span>
                    </Show>
                  </div>
                  <label class="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={draft.enabled}
                      disabled={locked.value}
                      onChange={(event) => model.update({ enabled: event.currentTarget.checked })}
                    />
                    <span>Reply automatically to mail sent to this address</span>
                  </label>
                  {/* The reply's details show while it is on; turning it off keeps them. */}
                  <Show when={() => model.draft.value?.enabled}>
                    <div class="flex flex-col gap-1.5">
                      <label for={`${prefix}-subject`} class="text-sm font-medium">
                        Subject
                      </label>
                      <input
                        id={`${prefix}-subject`}
                        type="text"
                        class={fieldClass}
                        maxLength={AUTO_REPLY_SUBJECT_MAX_LENGTH}
                        value={draft.subject}
                        disabled={locked.value}
                        aria-describedby={`${prefix}-subject-help`}
                        onInput={(event) => model.update({ subject: event.currentTarget.value })}
                      />
                      <p id={`${prefix}-subject-help`} class="text-sm text-muted">
                        Leave it empty to answer with "Auto:" and the subject of the message.
                      </p>
                    </div>
                    <div class="flex flex-col gap-1.5">
                      <label for={`${prefix}-reply`} class="text-sm font-medium">
                        Reply
                      </label>
                      <textarea
                        id={`${prefix}-reply`}
                        class={fieldClass}
                        rows={5}
                        maxLength={AUTO_REPLY_BODY_MAX_LENGTH}
                        value={draft.body}
                        disabled={locked.value}
                        onInput={(event) => model.update({ body: event.currentTarget.value })}
                      />
                    </div>
                    <div class="grid gap-4 sm:grid-cols-2">
                      <div class="flex flex-col gap-1.5">
                        <label for={`${prefix}-first`} class="text-sm font-medium">
                          First day
                        </label>
                        <input
                          id={`${prefix}-first`}
                          type="date"
                          class="h-10 rounded-control border border-line bg-surface px-3 text-sm text-ink disabled:opacity-60"
                          value={draft.firstDay}
                          disabled={locked.value}
                          onInput={(event) => model.update({ firstDay: event.currentTarget.value })}
                        />
                      </div>
                      <div class="flex flex-col gap-1.5">
                        <label for={`${prefix}-last`} class="text-sm font-medium">
                          Last day
                        </label>
                        <input
                          id={`${prefix}-last`}
                          type="date"
                          class="h-10 rounded-control border border-line bg-surface px-3 text-sm text-ink disabled:opacity-60"
                          value={draft.lastDay}
                          min={draft.firstDay || undefined}
                          disabled={locked.value}
                          onInput={(event) => model.update({ lastDay: event.currentTarget.value })}
                        />
                      </div>
                    </div>
                    <p class="text-sm text-muted">
                      Dates are optional and use {zone.value} time. Without them it runs until you
                      turn it off.
                    </p>
                    <p class="text-sm text-muted">
                      Each sender gets one reply every {AUTO_REPLY_WINDOW_DAYS} days; newsletters,
                      automatic mail and spam get none. Replies appear in Sent.
                    </p>
                  </Show>
                  <Show when={model.autoReplyProblem}>
                    {(message) => (
                      <p role="status" class="form-error">
                        {message}
                      </p>
                    )}
                  </Show>
                  <Outcome model={model} of="auto-reply" />
                  <div>
                    <Button
                      type="submit"
                      busy={model.busy.value === "auto-reply"}
                      disabled={
                        locked.value ||
                        !model.autoReplyDirty.value ||
                        Boolean(model.autoReplyProblem.value)
                      }
                    >
                      Save automatic reply
                    </Button>
                  </div>
                </form>
              </section>
            </>
          )}
        </Show>
      </Show>
      <BlockedSenders context={context} />
    </div>
  );
}
