import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { useRef } from "preact/hooks";
import { useLocation } from "preact-iso";
import { ArrowDown, ArrowUp, PenLine, Trash2 } from "lucide-preact";
import {
  hasFilterAction,
  type AutomationCall,
  type MailFilter,
} from "../../core/contracts/mail-filters.ts";
import type { ForwardRule } from "../../core/contracts/mail-forwarding.ts";
import { SERVICE_POLICY } from "../../core/contracts/service-policy.ts";
import {
  describeAutomationCall,
  describeFilterActions,
  describeFilterConditions,
} from "../../core/mail-filters.ts";
import { MailFiltersModel } from "../../core/models/mail-filters.ts";
import { Alert } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { FeedbackToast } from "../components/FeedbackToast.tsx";
import { ConfirmationDialog } from "../components/ConfirmationDialog.tsx";
import { Loading } from "../components/Loading.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { TextField } from "../components/TextField.tsx";
import { forwardHandoff, type ForwardHandoff } from "../lib/forward-handoff.ts";
import { useRefreshOnReturn } from "../lib/use-refresh-on-return.ts";
import { useServices } from "../services.ts";

const selectClass = "field-select font-normal";
/** Section labels inside the editor: small, muted, not headings of their own. */
const legendClass = "mb-1 text-[13px] font-medium text-muted";
export const FORWARDING_PATH = "/app/automations/forwarding";

const SIGNATURE_SNIPPET = `import { createHmac, timingSafeEqual } from "node:crypto";

function isSignedCall(header, rawBody, secret) {
  const { t, v1 } = Object.fromEntries(header.split(",").map((part) => part.split("=")));
  const expected = createHmac("sha256", secret).update(\`\${t}.\${rawBody}\`).digest("hex");
  const fresh = Math.abs(Date.now() / 1000 - Number(t)) < 300;
  return fresh && typeof v1 === "string" && v1.length === expected.length &&
    timingSafeEqual(Buffer.from(v1), Buffer.from(expected));
}`;

type Removing = { kind: "automation"; row: MailFilter } | { kind: "forward"; row: ForwardRule };

const when = (time: number) =>
  new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** "From contains billing · Subject contains invoice" for a forwarding rule. */
function forwardConditions(rule: ForwardRule, categoryName: (id: string) => string | undefined) {
  return [
    rule.conditions.fromContains && `From contains ${rule.conditions.fromContains}`,
    rule.conditions.toContains && `To contains ${rule.conditions.toContains}`,
    rule.conditions.subjectContains && `Subject contains ${rule.conditions.subjectContains}`,
    rule.conditions.bodyContains && `Body contains ${rule.conditions.bodyContains}`,
    rule.categoryId && `Filed under ${categoryName(rule.categoryId) ?? "a category"}`,
    rule.invoiceCondition && "An invoice total matches",
    rule.conditions.details && "Invoice details match",
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Automations (ADR 0233, 0251): when new mail matches, file it, star it, mark
 * it read, move it to Trash, call an endpoint or forward it. Every member can
 * read them; owners and admins change them. Forwarding rules keep their own
 * editor on the Forwarding page and appear here in the same list.
 */
export function Automations() {
  const { api, session, organizations } = useServices();
  const { route } = useLocation();
  const context = useComputed(() => {
    const user = session.user.value,
      org = organizations.activeId.value,
      role = organizations.myRole.value,
      signedIn = session.status.value === "signed-in",
      pending = session.pending.value,
      ready = organizations.status.value === "ready",
      switching = organizations.switching.value;
    return user && org && signedIn && !pending && ready && !switching
      ? `${user.id}:${org}:${role}`
      : null;
  });
  const model = useModel(() => new MailFiltersModel(api, context, () => crypto.randomUUID()));
  const removing = useSignal<Removing | null>(null),
    retrying = useSignal<string | null>(null),
    copied = useSignal<"idle" | "copied" | "failed">("idle"),
    // Which control started the running write, so only it shows as busy.
    started = useSignal<string | null>(null),
    // The editor is closed until New automation, Edit or a message opens it.
    open = useSignal(window.location.hash === "#automation-editor"),
    // "Forward to an address" in the action list, and the confirmed address.
    forward = useSignal(false),
    forwardTo = useSignal(""),
    // Forwarding waits until the person has copied a new signing secret.
    afterSecret = useSignal<ForwardHandoff | null>(null);
  /** Runs one write and marks `key`'s control busy until it settles. */
  function run<T>(key: string, work: () => Promise<T>) {
    started.value = key;
    return work().finally(() => {
      if (started.peek() === key) started.value = null;
    });
  }
  const busyOn = (key: string) => model.busy.value && started.value === key;
  useSignalEffect(() => {
    void context.value;
    removing.value = null;
  });
  const fields = model.fields;
  const untouched = () =>
    !model.editing.peek() &&
    !fields.name.peek() &&
    !fields.from.peek() &&
    !fields.recipientContains.peek() &&
    !fields.subjectContains.peek() &&
    !fields.bodyContains.peek() &&
    !fields.endpointUrl.peek();
  // A return reloads only an untouched page; a reload never resets the editor.
  useRefreshOnReturn(
    () => model.load({ quiet: true }),
    () =>
      !model.busy.peek() &&
      model.status.peek() === "ready" &&
      !removing.peek() &&
      !model.secret.peek() &&
      untouched(),
  );
  // "Automate messages like this" opens this page with `?like=<message id>`;
  // the editor starts from that message once, and only while it is empty.
  const like = useRef(new URLSearchParams(window.location.search).get("like"));
  useSignalEffect(() => {
    if (model.status.value !== "ready" || !model.canManage.value) return;
    const id = like.current;
    if (!id || !untouched()) return;
    like.current = null;
    open.value = true;
    void model.loadLike(id).then(() => document.getElementById("automation-name")?.focus());
  });
  function openEditor(filter?: MailFilter) {
    if (filter) model.edit(filter);
    else model.reset();
    forward.value = false;
    open.value = true;
    requestAnimationFrame(() => {
      document.getElementById("automation-editor")?.scrollIntoView({ block: "start" });
      document.getElementById("automation-name")?.focus();
    });
  }
  function closeEditor() {
    model.reset();
    forward.value = false;
    open.value = false;
  }
  /** Forwarding has its own steps; its editor starts from these conditions. */
  function handoff(destinationId = ""): ForwardHandoff {
    return {
      name: fields.name.peek(),
      mailboxId: fields.mailboxId.peek(),
      fromContains: fields.from.peek(),
      toContains: fields.recipientContains.peek(),
      subjectContains: fields.subjectContains.peek(),
      bodyContains: fields.bodyContains.peek(),
      destinationId,
    };
  }
  function forwardWith(next: ForwardHandoff) {
    forwardHandoff.value = next;
    route(`${FORWARDING_PATH}#new-rule`);
  }
  /** Saves the automation; a checked "Forward to an address" then continues on
   * the Forwarding page, which needs its own rule. Forwarding alone saves nothing here. */
  async function submit() {
    const forwarding = forward.peek() && forwardTo.peek() ? handoff(forwardTo.peek()) : null;
    const others =
      fields.categoryId.peek() ||
      fields.star.peek() ||
      fields.markRead.peek() ||
      fields.trash.peek() ||
      fields.callEndpoint.peek();
    if (forwarding && !others && !model.editing.peek()) return forwardWith(forwarding);
    const ok = await run("save", () => model.save());
    if (!ok) return;
    forward.value = false;
    open.value = false;
    if (forwarding && model.secret.peek()) afterSecret.value = forwarding;
    else if (forwarding) return forwardWith(forwarding);
    // The saved automation, its notice and any new secret are at the top.
    document
      .getElementById(model.secret.peek() ? "automation-secret" : "saved-automations")
      ?.scrollIntoView({ block: "center" });
  }
  async function confirmRemove() {
    const target = removing.peek(),
      key = context.peek();
    if (!target) return;
    const ok =
      target.kind === "automation"
        ? await model.remove(target.row)
        : await model.removeForward(target.row);
    if (ok && key === context.peek() && removing.peek() === target) removing.value = null;
  }
  async function retry(filter: MailFilter, call: AutomationCall) {
    retrying.value = call.id;
    try {
      await model.retryCall(filter, call);
    } finally {
      retrying.value = null;
    }
  }
  async function copySecret(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      copied.value = "copied";
    } catch {
      copied.value = "failed";
    }
  }
  const locked = useComputed(() => model.busy.value || !model.canManage.value);
  const mailboxName = (id: string | null) =>
    id ? model.mailboxes.value.find((row) => row.id === id)?.address : null;
  const empty = useComputed(() => !model.filters.value.length && !model.forwardRules.value.length);
  const confirmed = useComputed(() =>
    model.forwardDestinations.value.filter((row) => row.verified),
  );
  // An edit or a change made elsewhere keeps the editor open.
  const editorShown = useComputed(
    () => open.value || Boolean(model.editing.value) || Boolean(model.conflict.value),
  );

  return (
    <div class="flex min-w-0 flex-col gap-6">
      <PageHeader
        title="Automations"
        description="When new mail matches, it is filed, starred, forwarded or sent to your endpoint."
      />
      <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
      <FeedbackToast message={model.notice} empty={null} />
      <Show when={model.secret}>
        {(shown) => (
          <Card>
            <section aria-label="Signing secret" class="flex flex-col gap-3" id="automation-secret">
              <h2 class="font-semibold">Signing secret for {shown.name}</h2>
              <p class="text-sm text-muted">
                Copy it now: it won’t be shown again. Your endpoint uses it to check that a call
                came from ReSynapse Mail.
              </p>
              <details class="quiet-details">
                <summary>How your endpoint checks a call</summary>
                <p class="text-sm text-muted">
                  Each call has a <code>Senlo-Signature: t=…,v1=…</code> header. Compute HMAC-SHA256
                  of <code>t</code>, a dot and the raw request body, keyed with this secret, and
                  compare its hex with <code>v1</code>. Refuse calls whose <code>t</code> is more
                  than five minutes old, and use <code>Senlo-Delivery</code> to drop repeats.
                </p>
                <pre class="overflow-x-auto rounded-control bg-canvas p-3 text-xs">
                  {SIGNATURE_SNIPPET}
                </pre>
              </details>
              <div class="flex flex-wrap items-center gap-2">
                <input
                  aria-label="Signing secret"
                  class="min-w-0 flex-1 rounded-control border border-line bg-surface px-3 py-2 font-mono text-sm text-ink"
                  value={shown.value}
                  readOnly
                  onFocus={(event) => event.currentTarget.select()}
                />
                <Button variant="secondary" onClick={() => void copySecret(shown.value)}>
                  {copied.value === "copied" ? "Copied" : "Copy"}
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => {
                    copied.value = "idle";
                    model.dismissSecret();
                    const next = afterSecret.peek();
                    afterSecret.value = null;
                    if (next) forwardWith(next);
                  }}
                >
                  Done
                </Button>
              </div>
              <Show when={() => copied.value === "failed"}>
                <p class="form-error">Couldn’t copy. Select the secret and copy it.</p>
              </Show>
            </section>
          </Card>
        )}
      </Show>
      <Show when={() => model.status.value === "loading"}>
        <Loading label="Loading automations…" />
      </Show>
      <Show when={() => model.status.value === "error"}>
        <div>
          <Button variant="secondary" onClick={() => void model.load()}>
            Try again
          </Button>
        </div>
      </Show>
      <Show when={() => model.status.value === "ready"}>
        <section id="saved-automations" aria-label="Saved automations" class="flex flex-col gap-3">
          <Show when={empty}>
            <p class="text-sm text-muted">No automations yet.</p>
          </Show>
          <Show when={() => !empty.value}>
            <div class="flex flex-col border-y border-line">
              <ol class="flex flex-col divide-y divide-line" aria-label="Automations in order">
                <For each={model.filters} getKey={(row) => row.id}>
                  {(filter, index) => {
                    const actions = describeFilterActions(filter.actions, model.categoryName.value),
                      box = mailboxName(filter.mailboxId),
                      [latest, ...earlier] = filter.calls;
                    return (
                      <li class="flex flex-wrap items-center gap-3 py-3">
                        <div class="min-w-0 flex-1 basis-64">
                          <strong class="break-words">{filter.name}</strong>
                          <p class="break-words text-sm text-muted">
                            {describeFilterConditions(filter.conditions)}
                            {box ? ` · In ${box}` : ""}
                          </p>
                          <p class="break-words text-sm">
                            {hasFilterAction(filter.actions)
                              ? actions
                              : "Nothing to do. Edit it to choose an action."}
                          </p>
                          {latest ? (
                            <div class="mt-1 flex flex-col gap-1 text-sm text-muted">
                              <p class="flex flex-wrap items-center gap-2">
                                <span>
                                  Last call, {when(latest.updatedAt)}:{" "}
                                  {describeAutomationCall(latest)}
                                </span>
                                <Show
                                  when={() => latest.state === "failed" && model.canManage.value}
                                >
                                  <Button
                                    variant="ghost"
                                    aria-label={`Retry the last call of ${filter.name}`}
                                    busy={retrying.value === latest.id}
                                    disabled={locked.value}
                                    onClick={() => void retry(filter, latest)}
                                  >
                                    Retry
                                  </Button>
                                </Show>
                              </p>
                              {earlier.length ? (
                                <details class="quiet-details">
                                  <summary>Earlier calls</summary>
                                  <ul class="flex flex-col gap-1">
                                    {earlier.map((call) => (
                                      <li key={call.id} class="flex flex-wrap items-center gap-2">
                                        <span>
                                          {when(call.updatedAt)}: {describeAutomationCall(call)}
                                        </span>
                                        {call.state === "failed" && model.canManage.value ? (
                                          <Button
                                            variant="ghost"
                                            aria-label={`Retry the call of ${when(call.updatedAt)}`}
                                            busy={retrying.value === call.id}
                                            disabled={locked.value}
                                            onClick={() => void retry(filter, call)}
                                          >
                                            Retry
                                          </Button>
                                        ) : null}
                                      </li>
                                    ))}
                                  </ul>
                                </details>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                        <Show when={model.canManage}>
                          <label class="filter-switch flex items-center gap-2 text-sm">
                            <input
                              type="checkbox"
                              role="switch"
                              aria-label={`Turn ${filter.name} ${filter.enabled ? "off" : "on"}`}
                              checked={filter.enabled}
                              disabled={locked.value}
                              aria-busy={busyOn(`switch:${filter.id}`) || undefined}
                              onChange={(event) => {
                                const on = event.currentTarget.checked;
                                void run(`switch:${filter.id}`, () => model.setEnabled(filter, on));
                              }}
                            />
                            {filter.enabled ? "On" : "Off"}
                          </label>
                          <div class="flex items-center gap-1">
                            <button
                              type="button"
                              class="icon-button"
                              aria-label={`Move ${filter.name} up`}
                              title="Move up"
                              disabled={locked.value || index === 0}
                              aria-busy={busyOn(`up:${filter.id}`) || undefined}
                              onClick={() =>
                                void run(`up:${filter.id}`, () => model.move(filter, -1))
                              }
                            >
                              <ArrowUp size={16} />
                            </button>
                            <button
                              type="button"
                              class="icon-button"
                              aria-label={`Move ${filter.name} down`}
                              title="Move down"
                              disabled={locked.value || index === model.filters.value.length - 1}
                              aria-busy={busyOn(`down:${filter.id}`) || undefined}
                              onClick={() =>
                                void run(`down:${filter.id}`, () => model.move(filter, 1))
                              }
                            >
                              <ArrowDown size={16} />
                            </button>
                            <button
                              type="button"
                              class="icon-button"
                              aria-label={`Edit ${filter.name}`}
                              title="Edit"
                              disabled={locked.value}
                              onClick={() => openEditor(filter)}
                            >
                              <PenLine size={16} />
                            </button>
                            <button
                              type="button"
                              class="icon-button"
                              aria-label={`Remove ${filter.name}`}
                              title="Remove"
                              disabled={locked.value}
                              onClick={() => {
                                model.error.value = null;
                                removing.value = { kind: "automation", row: filter };
                              }}
                            >
                              <Trash2 size={16} />
                            </button>
                          </div>
                        </Show>
                        <Show when={() => !model.canManage.value && !filter.enabled}>
                          <span class="text-sm text-muted">Off</span>
                        </Show>
                      </li>
                    );
                  }}
                </For>
              </ol>
              <Show when={() => model.forwardRules.value.length > 0}>
                <ul
                  class={`flex flex-col divide-y divide-line border-line ${model.filters.value.length ? "border-t" : ""}`}
                  aria-label="Forwarding automations"
                >
                  <For each={model.forwardRules} getKey={(row) => row.id}>
                    {(rule) => {
                      const destination = model.forwardDestinations.value.find(
                          (row) => row.id === rule.destinationId,
                        )?.address,
                        conditions = forwardConditions(rule, model.categoryName.value);
                      return (
                        <li class="flex flex-wrap items-center gap-3 py-3">
                          <div class="min-w-0 flex-1 basis-64">
                            <strong class="break-words">{rule.name}</strong>
                            <p class="break-words text-sm text-muted">
                              {conditions || "Every new message"}
                              {` · In ${mailboxName(rule.mailboxId) ?? "a mailbox"}`}
                            </p>
                            <p class="break-words text-sm">
                              Forward to {destination ?? "an address that is no longer set up"}
                            </p>
                          </div>
                          <label class="filter-switch flex items-center gap-2 text-sm">
                            <input
                              type="checkbox"
                              role="switch"
                              aria-label={`Turn ${rule.name} ${rule.enabled ? "off" : "on"}`}
                              checked={rule.enabled}
                              disabled={locked.value}
                              aria-busy={busyOn(`forward:${rule.id}`) || undefined}
                              onChange={(event) => {
                                const on = event.currentTarget.checked;
                                void run(`forward:${rule.id}`, () =>
                                  model.setForwardEnabled(rule, on),
                                );
                              }}
                            />
                            {rule.enabled ? "On" : "Off"}
                          </label>
                          <div class="flex items-center gap-1">
                            <a
                              class="icon-button"
                              aria-label={`Edit ${rule.name}`}
                              title="Edit"
                              href={`${FORWARDING_PATH}?rule=${encodeURIComponent(rule.id)}#new-rule`}
                            >
                              <PenLine size={16} />
                            </a>
                            <button
                              type="button"
                              class="icon-button"
                              aria-label={`Remove ${rule.name}`}
                              title="Remove"
                              disabled={locked.value}
                              onClick={() => {
                                model.error.value = null;
                                removing.value = { kind: "forward", row: rule };
                              }}
                            >
                              <Trash2 size={16} />
                            </button>
                          </div>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </Show>
            </div>
          </Show>
          <Show when={model.forwardMore}>
            <p class="text-sm text-muted">
              More forwarding automations are on the{" "}
              <a class="text-accent underline" href={FORWARDING_PATH}>
                Forwarding
              </a>{" "}
              page.
            </p>
          </Show>
        </section>
        <Show when={() => !model.canManage.value}>
          <p class="text-sm text-muted">Automations can't be changed from this account.</p>
        </Show>
        <Show when={() => model.canManage.value && !editorShown.value}>
          <div>
            <Button onClick={() => openEditor()}>New automation</Button>
          </div>
        </Show>
        <Show when={() => model.canManage.value && editorShown.value}>
          <Card>
            <section
              id="automation-editor"
              aria-label="Automation editor"
              class="flex flex-col gap-5"
            >
              <h2 class="font-semibold">
                {model.editing.value ? "Edit automation" : "New automation"}
              </h2>
              <form
                aria-label="Automation"
                class="flex flex-col gap-5"
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  void submit();
                }}
              >
                <div class="flex flex-col gap-1.5">
                  <label for="automation-name" class="text-sm font-medium">
                    Name
                  </label>
                  <input
                    id="automation-name"
                    class="w-full rounded-control border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-muted aria-invalid:border-danger"
                    maxLength={100}
                    placeholder="For example, Newsletters"
                    value={fields.name}
                    aria-invalid={model.errors.value.name ? true : undefined}
                    disabled={locked.value}
                    onInput={(event) => (fields.name.value = event.currentTarget.value)}
                  />
                  <Show when={() => model.errors.value.name}>
                    {(message) => <p class="form-error">{message}</p>}
                  </Show>
                </div>
                <fieldset class="flex flex-col gap-3">
                  <legend class={legendClass}>When a new message</legend>
                  {/* One "From" label for the row: how to match, then the sender. */}
                  <div class="flex flex-col gap-1.5">
                    <span id="automation-from" class="text-sm font-medium">
                      From
                    </span>
                    <div
                      class="flex flex-wrap items-center gap-2"
                      role="group"
                      aria-labelledby="automation-from"
                    >
                      <select
                        aria-label="From match"
                        class={selectClass}
                        value={fields.fromMatch.value}
                        disabled={locked.value}
                        onChange={(event) =>
                          (fields.fromMatch.value = event.currentTarget.value as "contains" | "is")
                        }
                      >
                        <option value="contains">contains</option>
                        <option value="is">is exactly</option>
                      </select>
                      <input
                        aria-label="Sender"
                        class="min-w-48 flex-1 rounded-control border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-muted"
                        value={fields.from}
                        placeholder={
                          fields.fromMatch.value === "is"
                            ? "news@example.com or example.com"
                            : "A name, address or domain"
                        }
                        disabled={locked.value}
                        onInput={(event) => (fields.from.value = event.currentTarget.value)}
                      />
                    </div>
                  </div>
                  <TextField
                    label="To or Cc contains"
                    value={fields.recipientContains}
                    disabled={locked.value}
                  />
                  <TextField
                    label="Subject contains"
                    value={fields.subjectContains}
                    disabled={locked.value}
                  />
                  <TextField
                    label="Body contains"
                    value={fields.bodyContains}
                    disabled={locked.value}
                  />
                  <label class="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={fields.hasAttachment.value}
                      disabled={locked.value}
                      onChange={(event) =>
                        (fields.hasAttachment.value = event.currentTarget.checked)
                      }
                    />
                    Has an attachment
                  </label>
                  <Show when={() => model.mailboxes.value.length > 1}>
                    <label class="flex flex-col gap-1.5 text-sm font-medium">
                      Arrives in
                      <select
                        aria-label="Arrives in"
                        class={selectClass}
                        value={fields.mailboxId.value}
                        disabled={locked.value}
                        onChange={(event) => (fields.mailboxId.value = event.currentTarget.value)}
                      >
                        <option value="">Any mailbox</option>
                        <For each={model.mailboxes} getKey={(row) => row.id}>
                          {(row) => <option value={row.id}>{row.address}</option>}
                        </For>
                      </select>
                    </label>
                  </Show>
                  <Show when={() => model.errors.value.conditions}>
                    {(message) => <Alert>{message}</Alert>}
                  </Show>
                </fieldset>
                <fieldset class="flex flex-col gap-2">
                  <legend class={legendClass}>Do this</legend>
                  <label class="flex flex-wrap items-center gap-2 text-sm">
                    File under
                    <select
                      aria-label="File under"
                      class={selectClass}
                      value={fields.categoryId.value}
                      disabled={locked.value}
                      onChange={(event) => (fields.categoryId.value = event.currentTarget.value)}
                    >
                      <option value="">No category</option>
                      <For each={model.categories} getKey={(row) => row.id}>
                        {(row) => <option value={row.id}>{row.name}</option>}
                      </For>
                    </select>
                  </label>
                  <label class="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={fields.star.value}
                      disabled={locked.value}
                      onChange={(event) => (fields.star.value = event.currentTarget.checked)}
                    />
                    Star
                  </label>
                  <label class="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={fields.markRead.value}
                      disabled={locked.value}
                      onChange={(event) => (fields.markRead.value = event.currentTarget.checked)}
                    />
                    Mark as read
                  </label>
                  <label class="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={fields.trash.value}
                      disabled={locked.value}
                      onChange={(event) => (fields.trash.value = event.currentTarget.checked)}
                    />
                    Move to Trash
                  </label>
                  <label class="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={fields.callEndpoint.value}
                      disabled={locked.value}
                      onChange={(event) =>
                        (fields.callEndpoint.value = event.currentTarget.checked)
                      }
                    />
                    Call an endpoint
                  </label>
                  <Show when={fields.callEndpoint}>
                    <div class="flex flex-col gap-2 pb-1 pl-6">
                      <TextField
                        label="Endpoint address"
                        value={fields.endpointUrl}
                        placeholder="https://hooks.example.com/mail"
                        autoComplete="off"
                        error={model.errors.value.endpointUrl}
                        help="Each matching message is sent to it as signed JSON."
                        disabled={locked.value}
                      />
                      <Show
                        when={() =>
                          Boolean(model.editing.value?.actions.endpointUrl) &&
                          fields.endpointUrl.value.trim() ===
                            model.editing.value?.actions.endpointUrl
                        }
                      >
                        <div>
                          <Button
                            variant="secondary"
                            busy={busyOn("rotate")}
                            disabled={model.busy.value}
                            onClick={() => {
                              const target = model.editing.peek();
                              if (target) void run("rotate", () => model.rotateSecret(target));
                            }}
                          >
                            New signing secret
                          </Button>
                        </div>
                      </Show>
                    </div>
                  </Show>
                  <Show
                    when={() => confirmed.value.length > 0 && !model.editing.value}
                    fallback={
                      <p class="flex flex-wrap items-center gap-2 text-sm">
                        <span>Forward to an address</span>
                        <a
                          class="text-muted underline"
                          href={`${FORWARDING_PATH}#new-rule`}
                          onClick={(event) => {
                            event.preventDefault();
                            forwardWith(handoff());
                          }}
                        >
                          Set up forwarding
                        </a>
                      </p>
                    }
                  >
                    <label class="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={forward.value}
                        disabled={locked.value}
                        onChange={(event) => {
                          forward.value = event.currentTarget.checked;
                          if (forward.value && !forwardTo.peek())
                            forwardTo.value = confirmed.peek()[0]?.id ?? "";
                        }}
                      />
                      Forward to an address
                    </label>
                    <Show when={forward}>
                      <div class="flex flex-col gap-1.5 pb-1 pl-6">
                        <select
                          aria-label="Forward to"
                          class={selectClass}
                          value={forwardTo.value}
                          disabled={locked.value}
                          onChange={(event) => (forwardTo.value = event.currentTarget.value)}
                        >
                          <For each={confirmed} getKey={(row) => row.id}>
                            {(row) => <option value={row.id}>{row.address}</option>}
                          </For>
                        </select>
                        <p class="text-sm text-muted">
                          Forwarding is its own rule: saving continues on the Forwarding page with
                          these conditions.
                        </p>
                      </div>
                    </Show>
                  </Show>
                  <Show when={() => model.errors.value.actions}>
                    {(message) => <Alert>{message}</Alert>}
                  </Show>
                </fieldset>
                <Show when={model.conflict}>
                  {(found) => (
                    <div
                      role="alert"
                      aria-label="Automation changed elsewhere"
                      class="flex flex-col gap-3 border-t border-line pt-4 text-sm"
                    >
                      {found.kind === "changed" ? (
                        <>
                          <p>
                            <strong>This automation was changed somewhere else.</strong> Your edits
                            are still here.
                          </p>
                          <p class="break-words text-muted">
                            Saved now: {found.saved.name} · {found.saved.enabled ? "On" : "Off"} ·{" "}
                            {describeFilterConditions(found.saved.conditions) || "No conditions"} →{" "}
                            {describeFilterActions(found.saved.actions, model.categoryName.value) ||
                              "No action"}
                          </p>
                        </>
                      ) : (
                        <p>
                          <strong>This automation was removed somewhere else.</strong> Your edits
                          are still here.
                        </p>
                      )}
                      <div class="flex flex-wrap gap-2">
                        <Button
                          busy={busyOn("keep")}
                          disabled={model.busy.value}
                          onClick={() =>
                            void run("keep", () => model.keepMine()).then((ok) => {
                              if (ok) open.value = false;
                            })
                          }
                        >
                          {found.kind === "changed" ? "Keep my changes" : "Add it again"}
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={model.busy.value}
                          onClick={() => {
                            const removed = model.conflict.peek()?.kind === "removed";
                            model.takeSaved();
                            if (removed) closeEditor();
                          }}
                        >
                          {found.kind === "changed" ? "Use the saved version" : "Discard my edits"}
                        </Button>
                      </div>
                    </div>
                  )}
                </Show>
                <div class="flex flex-wrap gap-2">
                  <Button
                    type="submit"
                    busy={busyOn("save")}
                    disabled={
                      model.busy.value || !model.canManage.value || Boolean(model.conflict.value)
                    }
                  >
                    {model.editing.value ? "Save automation" : "Add automation"}
                  </Button>
                  <Button variant="ghost" disabled={model.busy.value} onClick={closeEditor}>
                    Cancel
                  </Button>
                </div>
              </form>
            </section>
          </Card>
        </Show>
        <details class="quiet-details">
          <summary>How automations work</summary>
          <p class="text-sm text-muted">
            An automation matches when every condition you fill in matches, ignoring case. Text is
            matched as written: there are no wildcards. Every matching automation runs; the first
            category wins.
          </p>
          <p class="text-sm text-muted">
            Automations run after the spam check, so mail moved to Spam is never touched. They act
            on new mail only: existing mail and imports stay where they are. Anything you change
            yourself afterwards is kept.
          </p>
          <p class="text-sm text-muted">
            A sender’s address can be forged. Mail in Trash is deleted after{" "}
            {SERVICE_POLICY.trashRetentionDays} days.
          </p>
          <Show when={model.canManage}>
            <p class="text-sm text-muted">
              Forwarding addresses, held copies and delivery are on the{" "}
              <a class="text-accent underline" href={FORWARDING_PATH}>
                Forwarding
              </a>{" "}
              page.
            </p>
          </Show>
        </details>
      </Show>
      <Show when={removing}>
        {(target) => (
          <ConfirmationDialog
            title={`Remove ${target.row.name}?`}
            confirmLabel="Remove automation"
            confirm={() => void confirmRemove()}
            cancel={() => (removing.value = null)}
            busy={model.busy.value}
            error={model.error.value}
          >
            <p>
              {target.kind === "forward"
                ? "New mail stops being forwarded this way. Copies already sent stay sent."
                : "New mail stops being handled this way. Mail it already handled stays where it is."}
            </p>
          </ConfirmationDialog>
        )}
      </Show>
    </div>
  );
}
