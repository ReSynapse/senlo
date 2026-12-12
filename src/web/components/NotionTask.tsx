import { SuggestionEvidence } from "./SuggestionEvidence.tsx";
import { MailDetails } from "./MailDetails.tsx";
import { useComputed, useModel, type ReadonlySignal } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { useId } from "preact/hooks";
import {
  NotionTaskModel,
  notionTaskLabel,
  invoiceTaskAmount,
  invoiceTaskReason,
} from "../../core/models/notion-task.ts";
import { notionTaskStore } from "../lib/notion-task-store.ts";
import { useServices } from "../services.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { TextField } from "./TextField.tsx";
import { Loading } from "./Loading.tsx";
import { usePressed } from "../lib/pressed.ts";

export function NotionTask({
  source,
}: {
  source: ReadonlySignal<{
    id: string;
    subject: string;
    suggestedTask?: import("../../core/mail-suggestions.ts").SuggestedTask;
    suggestionQuotes?: string[];
  } | null>;
}) {
  const { api, session, organizations } = useServices(),
    prefix = useId();
  const context = useComputed(() => {
    const user = session.user.value,
      org = organizations.activeId.value,
      message = source.value,
      status = session.status.value,
      pending = session.pending.value,
      orgStatus = organizations.status.value,
      switching = organizations.switching.value,
      role = organizations.myRole.value,
      revision = session.revision.value;
    return user?.emailVerified &&
      org &&
      role &&
      message &&
      status === "signed-in" &&
      !pending &&
      orgStatus === "ready" &&
      !switching
      ? {
          storageKey: `${user.id}:${org}:${message.id}`,
          authorityKey: `${user.id}:${org}:${message.id}:${role}:${revision}`,
          mailId: message.id,
          subject: message.subject,
          suggestedTask: message.suggestedTask,
          canAnalyzeInvoices: role
            .split(",")
            .some((value) => value.trim() === "owner" || value.trim() === "admin"),
        }
      : null;
  });
  const model = useModel(
    () => new NotionTaskModel(api, context, notionTaskStore, () => crypto.randomUUID()),
  );
  const pressed = usePressed();
  const busy = (name: string) => pressed.busy(name, model.busy.value);
  const invoiceBusy = (name: string) => pressed.busy(name, model.invoiceStatus.value === "loading");
  return (
    <div class="flex max-h-[75dvh] flex-col gap-4 overflow-y-auto p-5">
      <Show when={() => !context.value}>
        <p class="text-sm text-muted">
          Verify your email and choose a workspace to create Notion tasks.
        </p>
      </Show>
      <SuggestionEvidence quotes={source.value?.suggestionQuotes} />
      <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
      <Show when={model.notice}>
        {(message) => (
          <p role="status" class="text-sm">
            {message}
          </p>
        )}
      </Show>
      <Show when={() => model.status.value === "loading"}>
        <Loading label="Loading Notion task status…" />
      </Show>
      <Show when={() => model.settings.value?.mode === "captured"}>
        <p role="status" class="rounded-control border border-line p-3 text-sm">
          Local captured preview. No real Notion account is contacted.
        </p>
      </Show>
      <Show when={() => Boolean(context.value) && model.status.value !== "loading"}>
        <div>
          <Button
            variant="secondary"
            disabled={model.busy.value}
            busy={busy("refresh")}
            onClick={() => void pressed.press("refresh", () => model.refresh())}
          >
            Refresh task status
          </Button>
        </div>
      </Show>
      <Show
        when={() =>
          model.status.value === "ready" &&
          (!model.settings.value?.available ||
            model.settings.value?.connection?.state !== "active" ||
            !model.settings.value?.mapping?.enabled) &&
          !model.busy.value &&
          !model.receipt.value
        }
      >
        <p class="text-sm text-muted">
          Connect Notion and choose a task database in{" "}
          <a class="underline" href="/app/notion">
            Notion settings
          </a>
          .
        </p>
      </Show>
      <Show when={model.receipt}>
        {(receipt) => (
          <section aria-label="Notion task status" class="flex flex-col gap-3">
            <h3 class="font-semibold" aria-live="polite">
              {notionTaskLabel(receipt)}
            </h3>
            <p class="font-medium">{receipt.attempt.snapshot.title}</p>
            <Show when={() => Boolean(receipt.attempt.snapshot.notes)}>
              <p class="whitespace-pre-wrap break-words text-sm">
                {receipt.attempt.snapshot.notes}
              </p>
            </Show>
            <p class="text-sm text-muted">
              {receipt.attempt.snapshot.projectId ? "Project selected · " : ""}
              {receipt.attempt.snapshot.assigneeIds.length} assignee(s)
              {receipt.attempt.snapshot.dueDate ? ` · Due ${receipt.attempt.snapshot.dueDate}` : ""}
            </p>
            <Show when={() => receipt.attempt.state === "unknown"}>
              <p class="text-sm text-muted">
                We couldn't confirm this task. Look for it in Notion before trying again, even if a
                search finds nothing.
              </p>
            </Show>
            <Show when={() => receipt.taskState === "conflict"}>
              <p class="text-sm text-muted">
                Conflicting page evidence was found. Review this task in Notion before making
                changes.
              </p>
            </Show>
            <Show
              when={() => receipt.attempt.state === "unknown" || receipt.taskState === "conflict"}
            >
              <p class="text-sm text-muted">
                Saved recovery reference:{" "}
                <code class="break-all">{receipt.attempt.snapshot.reference}</code>
              </p>
            </Show>
            <div class="flex flex-wrap gap-2">
              <Show
                when={() =>
                  Boolean(receipt.attempt.pageUrl) && model.settings.value?.mode !== "captured"
                }
              >
                <a
                  class="inline-flex min-h-10 items-center rounded-control border border-line px-3 text-sm underline"
                  href={receipt.attempt.pageUrl!}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open task in Notion
                </a>
              </Show>
              <Show when={() => receipt.attempt.canReconcile}>
                <Button
                  variant="secondary"
                  disabled={!model.ready.value}
                  busy={busy("reconcile")}
                  onClick={() => void pressed.press("reconcile", () => model.reconcile())}
                >
                  Check Notion for task
                </Button>
              </Show>
              <Show
                when={() =>
                  receipt.attempt.canRetry && receipt.taskState === "open" && !model.retry.value
                }
              >
                <Button
                  variant="secondary"
                  disabled={!model.destinationReady.value}
                  onClick={model.prepareRetry}
                >
                  Review another attempt
                </Button>
              </Show>
            </div>
          </section>
        )}
      </Show>
      <Show when={model.unrecorded}>
        <div class="flex flex-col gap-2">
          <p class="text-sm text-muted">
            The earlier request may still be in progress. Starting another review is an explicit
            action; any existing task will be returned.
          </p>
          <div>
            <Button
              variant="secondary"
              disabled={!model.ready.value}
              onClick={model.acknowledgeUnrecorded}
            >
              Start another review
            </Button>
          </div>
        </div>
      </Show>
      <Show when={model.showForm}>
        <form
          aria-label="Notion task fields"
          class="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void model.form.submit();
          }}
        >
          <p class="text-sm text-muted">
            Destination: {model.settings.value?.mapping?.dataSourceName}
          </p>
          <MailDetails
            mailId={() => context.value?.mailId ?? null}
            locked={() => !model.canReview.value || !!model.review.value}
            captureEditor={() => model.captureAssistanceEdit()}
            apply={{
              title: (value) => {
                model.form.fields.title.value = value;
              },
              dueDate: (value) => {
                model.form.fields.dueDate.value = value;
              },
              projectReference: (value) => {
                const note = `Project reference: ${value}`;
                const next = model.form.fields.notes.peek()
                  ? `${model.form.fields.notes.peek()}\n${note}`
                  : note;
                if (next.length > 2000) {
                  model.error.value =
                    "The project reference would exceed the notes limit. Shorten the notes first.";
                  return false;
                }
                model.form.fields.notes.value = next;
              },
            }}
          />
          <Show when={() => context.value?.canAnalyzeInvoices === true}>
            <section
              aria-label="Invoice facts"
              class="flex flex-col gap-3 rounded-control border border-line p-3"
            >
              <h3 class="font-semibold">Invoice facts</h3>
              <p class="text-sm text-muted">
                Check the source quotes, then choose what to add. Loading facts leaves your task
                fields unchanged.
              </p>
              <Show when={model.invoiceError}>{(message) => <Alert>{message}</Alert>}</Show>
              <div class="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  disabled={!model.canLoadInvoiceFacts.value}
                  busy={invoiceBusy("invoice-load")}
                  onClick={() => void pressed.press("invoice-load", () => model.loadInvoiceFacts())}
                >
                  Load invoice facts
                </Button>
                <Show when={model.invoiceAttempt}>
                  <Button
                    variant="secondary"
                    disabled={!model.canCheckInvoiceFacts.value}
                    busy={invoiceBusy("invoice-check")}
                    onClick={() =>
                      void pressed.press("invoice-check", () => model.checkInvoiceFacts())
                    }
                  >
                    Check invoice facts
                  </Button>
                </Show>
                <Show
                  when={() => model.invoiceUnconfirmed.value || model.canResumeInvoiceFacts.value}
                >
                  <Button
                    variant="secondary"
                    disabled={!model.canResumeInvoiceFacts.value}
                    busy={invoiceBusy("invoice-resume")}
                    onClick={() =>
                      void pressed.press("invoice-resume", () => model.resumeInvoiceFacts())
                    }
                  >
                    Resume invoice analysis
                  </Button>
                </Show>
              </div>
              <Show
                when={() =>
                  model.invoiceUnconfirmed.value && model.invoiceStatus.value !== "loading"
                }
              >
                <p class="text-sm text-muted">
                  We couldn't confirm the analysis. Check it before resuming.
                </p>
              </Show>
              <Show when={model.invoiceFacts}>
                {(value) => (
                  <div class="flex flex-col gap-2 text-sm">
                    <p role="status">
                      {value.state === "pending" || value.state === "processing"
                        ? "Invoice analysis pending"
                        : value.state === "ready"
                          ? "Invoice facts ready"
                          : "No reliable invoice facts"}
                    </p>
                    <Show when={() => Boolean(value.reason)}>
                      <p class="text-muted">{invoiceTaskReason(value.reason)}</p>
                    </Show>
                    <Show when={() => Boolean(value.evidence)}>
                      <p class="font-medium">
                        Invoice total: {value.evidence?.facts.currency}{" "}
                        {invoiceTaskAmount(value.evidence?.facts.amountMinor ?? 0)}
                      </p>
                      <blockquote class="whitespace-pre-wrap break-words border-l-2 border-line pl-3">
                        {value.evidence?.facts.context.text}
                      </blockquote>
                      <p class="break-words text-muted">
                        Amount quote: {value.evidence?.facts.amountLiteral.text}
                      </p>
                      <p class="text-muted">
                        Currency quote: {value.evidence?.facts.currencyLiteral.text}
                      </p>
                      <div class="flex flex-wrap gap-2">
                        <Button
                          variant="secondary"
                          disabled={!model.canApplyInvoiceFacts.value}
                          busy={invoiceBusy("invoice-title")}
                          onClick={() =>
                            void pressed.press("invoice-title", () => model.useInvoiceTitle())
                          }
                        >
                          Use suggested title
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={!model.canApplyInvoiceFacts.value}
                          busy={invoiceBusy("invoice-notes")}
                          onClick={() =>
                            void pressed.press("invoice-notes", () => model.appendInvoiceNotes())
                          }
                        >
                          Append invoice notes
                        </Button>
                      </div>
                    </Show>
                  </div>
                )}
              </Show>
            </section>
          </Show>
          <TextField
            label="Task title"
            value={model.form.fields.title}
            error={model.form.errors.value.title}
            disabled={!model.canReview.value}
          />
          <TextField
            label="Notes to share"
            value={model.form.fields.notes}
            multiline
            error={model.form.errors.value.notes}
            placeholder="Add the notes you want to share"
            disabled={!model.canReview.value}
          />
          <Show when={() => Boolean(model.settings.value?.mapping?.fields.project)}>
            <div class="flex flex-col gap-2">
              <label for={`${prefix}-project`} class="text-sm font-medium">
                Project
              </label>
              <select
                id={`${prefix}-project`}
                class="h-10 rounded-control border border-line bg-surface px-3 text-sm text-ink"
                value={model.form.fields.projectId.value ?? ""}
                disabled={!model.canReview.value}
                onChange={(event) => {
                  model.form.fields.projectId.value = event.currentTarget.value || null;
                }}
              >
                <option value="">No project</option>
                {model.form.fields.projectId.value &&
                  !model.projects.value.some(
                    (project) => project.id === model.form.fields.projectId.value,
                  ) && (
                    <option value={model.form.fields.projectId.value} disabled>
                      Previously selected project — load choices
                    </option>
                  )}
                {model.projects.value.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
              <div class="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  disabled={!model.canReview.value}
                  busy={busy("projects")}
                  onClick={() => void pressed.press("projects", () => model.choices("projects"))}
                >
                  Load projects
                </Button>
                <Show when={model.projectCursor}>
                  <Button
                    variant="secondary"
                    disabled={!model.canReview.value}
                    busy={busy("projects-more")}
                    onClick={() =>
                      void pressed.press("projects-more", () => model.choices("projects", true))
                    }
                  >
                    Load more projects
                  </Button>
                </Show>
              </div>
              <Show
                when={() =>
                  model.projects.value.length > 0 &&
                  !model.projectsComplete.value &&
                  !model.projectCursor.value
                }
              >
                <p class="text-sm text-muted">This project list is incomplete.</p>
              </Show>
            </div>
          </Show>
          <Show when={() => Boolean(model.settings.value?.mapping?.fields.assignees)}>
            <fieldset class="flex flex-col gap-2" disabled={!model.canReview.value}>
              <legend class="mb-2 text-sm font-medium">Assignees (up to 20)</legend>
              {model.people.value.map((person) => (
                <label key={person.id} class="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={model.form.fields.assigneeIds.value.includes(person.id)}
                    onChange={() => model.toggleAssignee(person.id)}
                  />
                  {person.name}
                </label>
              ))}
              <p class="text-sm text-muted">
                {model.form.fields.assigneeIds.value.length} selected
              </p>
              <div class="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  busy={busy("people")}
                  onClick={() => void pressed.press("people", () => model.choices("assignees"))}
                >
                  Load people
                </Button>
                <Show when={model.peopleCursor}>
                  <Button
                    variant="secondary"
                    busy={busy("people-more")}
                    onClick={() =>
                      void pressed.press("people-more", () => model.choices("assignees", true))
                    }
                  >
                    Load more people
                  </Button>
                </Show>
              </div>
              <Show
                when={() =>
                  model.people.value.length > 0 &&
                  !model.peopleComplete.value &&
                  !model.peopleCursor.value
                }
              >
                <p class="text-sm text-muted">
                  This people list is incomplete. Existing selections are retained.
                </p>
              </Show>
            </fieldset>
          </Show>
          <Show when={() => Boolean(model.settings.value?.mapping?.fields.due)}>
            <div class="flex flex-col gap-1.5">
              <label for={`${prefix}-due`} class="text-sm font-medium">
                Due date
              </label>
              <input
                id={`${prefix}-due`}
                type="date"
                class="h-10 rounded-control border border-line bg-surface px-3 text-sm text-ink"
                value={model.form.fields.dueDate.value ?? ""}
                disabled={!model.canReview.value}
                onInput={(event) => {
                  model.assistanceEdited();
                  model.form.fields.dueDate.value = event.currentTarget.value || null;
                }}
              />
              <Show when={() => Boolean(model.form.errors.value.dueDate)}>
                <p class="form-error">{model.form.errors.value.dueDate}</p>
              </Show>
            </div>
          </Show>
          <div>
            <Button type="submit" disabled={!model.canReview.value}>
              Review task
            </Button>
          </div>
        </form>
      </Show>
      <Show when={model.review}>
        {(pending) => (
          <section aria-label="Review Notion task" class="flex flex-col gap-3">
            <h3 class="font-semibold">Review task for {pending.destination}</h3>
            <p class="font-medium">{pending.values.title}</p>
            <p class="whitespace-pre-wrap break-words text-sm">
              {pending.values.notes || "No notes"}
            </p>
            <dl class="grid grid-cols-2 gap-2 text-sm">
              <dt class="text-muted">Project</dt>
              <dd>
                {pending.values.projectId
                  ? (model.projects.value.find((project) => project.id === pending.values.projectId)
                      ?.name ?? "Previously selected project")
                  : "No project"}
              </dd>
              <dt class="text-muted">Assignees</dt>
              <dd>
                {pending.values.assigneeIds.length
                  ? pending.values.assigneeIds
                      .map(
                        (id) =>
                          model.people.value.find((person) => person.id === id)?.name ??
                          "Previously selected person",
                      )
                      .join(", ")
                  : "None"}
              </dd>
              <dt class="text-muted">Due date</dt>
              <dd>{pending.values.dueDate ?? "Not set"}</dd>
              <dt class="text-muted">Source</dt>
              <dd>This email’s private link</dd>
            </dl>
            <p class="text-sm text-muted">
              Only these fields are shared. Your Notion database’s automations may still run.
            </p>
            <div class="flex flex-wrap gap-2">
              <Button
                disabled={!model.canCommit.value}
                busy={busy("commit")}
                onClick={() => void pressed.press("commit", () => model.commit())}
              >
                {pending.retry ? "Create another attempt" : "Create Notion task"}
              </Button>
              <Button variant="secondary" disabled={model.busy.value} onClick={model.editReview}>
                Change task fields
              </Button>
            </div>
          </section>
        )}
      </Show>
    </div>
  );
}
