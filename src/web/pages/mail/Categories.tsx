import { useSignal } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { useRef } from "preact/hooks";
import { Forward, PenLine, Plus, Trash2, Zap } from "lucide-preact";
import { ActionMenu } from "../../components/ActionMenu.tsx";
import type { MailModel } from "../../../core/models/mail.ts";
import type { CategorySuggestionsModel } from "../../../core/models/category-suggestions.ts";
import {
  automateCategoryHref,
  automationSummary,
  type CategoryAutomationsModel,
} from "../../../core/models/category-automations.ts";
import type { Category, CategoryView } from "../../../core/contracts/mail.ts";
import { Alert } from "../../components/Alert.tsx";
import { FeedbackToast } from "../../components/FeedbackToast.tsx";
import { ConfirmationDialog } from "../../components/ConfirmationDialog.tsx";
import { titleCase } from "./format.ts";
import { PageHeader } from "../../components/PageHeader.tsx";
import { WorkspaceAi } from "../../components/WorkspaceAi.tsx";

const VIEWS: { value: CategoryView; label: string; hint: string }[] = [
  { value: "chat", label: "Chat", hint: "Bubbles in one thread. Best for people." },
  {
    value: "page",
    label: "Page",
    hint: "The sender’s own design, full width. Best for newsletters and receipts.",
  },
];

export function Categories({
  model,
  suggestions,
  automations,
}: {
  model: MailModel;
  suggestions: CategorySuggestionsModel;
  automations: CategoryAutomationsModel;
}) {
  const editing = useSignal<string | null>(null),
    removing = useSignal<Category | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  function reset() {
    editing.value = null;
    name.value = "";
    description.value = "";
    color.value = "sage";
    view.value = "chat";
  }
  function edit(cat: Category) {
    editing.value = cat.id;
    name.value = cat.name;
    description.value = cat.description;
    color.value = cat.color;
    view.value = cat.view;
    nameInput.current?.focus();
  }
  const name = useSignal(""),
    description = useSignal(""),
    color = useSignal<"sage" | "blue" | "amber" | "rose" | "violet">("sage"),
    view = useSignal<CategoryView>("chat");
  return (
    <section class="settings-page">
      <PageHeader
        title="Categories"
        description="New mail is sorted by these descriptions. A category can also forward its mail."
      />
      <div class="mb-8">
        <WorkspaceAi />
      </div>
      <Show when={() => suggestions.suggestions.value.length > 0}>
        <section class="category-suggestions" aria-label="Suggested categories">
          <h2>Suggested for you</h2>
          <For each={suggestions.suggestions}>
            {(suggestion) => (
              <div class="category-setting suggested">
                <span class={`category-dot suggested ${suggestion.color}`} />
                <div>
                  <strong>{suggestion.name}</strong>
                  <p>
                    {suggestion.count} recent messages look like this. {suggestion.description}
                  </p>
                </div>
                <button
                  class="primary-button"
                  disabled={suggestions.busy.value || model.busy.value}
                  aria-label={`Add category ${suggestion.name}`}
                  onClick={() => void suggestions.accept(suggestion.key)}
                >
                  <Plus size={16} /> Add
                </button>
                <button
                  class="quiet-button"
                  disabled={suggestions.busy.value}
                  aria-label={`Dismiss suggestion ${suggestion.name}`}
                  onClick={() => void suggestions.dismiss(suggestion.key)}
                >
                  Not now
                </button>
              </div>
            )}
          </For>
        </section>
      </Show>
      <Show when={suggestions.error}>{(message) => <Alert>{message}</Alert>}</Show>
      <FeedbackToast message={suggestions.notice} empty="" />
      <div class="category-settings" role="list" aria-label="Email categories">
        <For each={model.categories}>
          {(cat) => (
            <div class="category-setting" role="listitem">
              <span class={`category-dot ${cat.color}`} />
              <div>
                <strong>{cat.name}</strong>
                <p>{cat.description}</p>
                <CategoryAutomationMenu cat={cat} model={model} automations={automations} />
              </div>
              <span class={`category-view ${cat.view}`}>
                {cat.view === "page" ? "Opens as page" : "Opens as chat"}
              </span>
              <button
                class="icon-button has-tip"
                data-tip="Edit"
                aria-label={`Edit category ${cat.name}`}
                disabled={model.busy.value}
                onClick={() => edit(cat)}
              >
                <PenLine size={16} />
              </button>
              <button
                class="icon-button has-tip"
                data-tip="Remove"
                aria-label={`Delete category ${cat.name}`}
                disabled={model.busy.value}
                onClick={() => {
                  model.error.value = null;
                  removing.value = cat;
                }}
              >
                <Trash2 size={16} />
              </button>
            </div>
          )}
        </For>
      </div>
      <h2>{editing.value ? "Edit category" : "Add a category"}</h2>
      <form
        class="settings-form"
        aria-label="Category settings"
        onSubmit={async (e) => {
          e.preventDefault();
          const input = {
            name: name.peek(),
            description: description.peek(),
            color: color.peek(),
            view: view.peek(),
          };
          const id = editing.peek();
          if (await (id ? model.editCategory(id, input) : model.addCategory(input))) reset();
        }}
      >
        <label>
          Category name
          <input
            required
            maxLength={40}
            ref={nameInput}
            value={name.value}
            onInput={(e) => (name.value = e.currentTarget.value)}
            placeholder="For example, Clients"
          />
        </label>
        <label>
          What belongs here?
          <textarea
            maxLength={500}
            rows={3}
            value={description.value}
            onInput={(e) => (description.value = e.currentTarget.value)}
            placeholder="Conversations with clients about active projects and proposals."
          />
        </label>
        <label>
          Color
          <select
            class="field-select"
            value={color.value}
            onChange={(e) => (color.value = e.currentTarget.value as typeof color.value)}
          >
            {["sage", "blue", "amber", "rose", "violet"].map((v) => (
              <option key={v} value={v}>
                {titleCase(v)}
              </option>
            ))}
          </select>
        </label>
        <fieldset class="view-choice">
          <legend>Open messages as</legend>
          {VIEWS.map((option) => (
            <label key={option.value}>
              <input
                type="radio"
                name="category-view"
                value={option.value}
                checked={view.value === option.value}
                onChange={() => (view.value = option.value)}
              />
              <span>
                <strong>{option.label}</strong>
                <small>{option.hint}</small>
              </span>
            </label>
          ))}
        </fieldset>
        <div class="dialog-actions">
          <button class="primary-button" disabled={model.busy.value}>
            {editing.value ? <PenLine size={16} /> : <Plus size={16} />}
            {editing.value ? "Save changes" : "Add category"}
          </button>
          <Show when={editing}>
            <button type="button" class="quiet-button" disabled={model.busy.value} onClick={reset}>
              Cancel editing
            </button>
          </Show>
        </div>
      </form>
      <Show when={removing}>
        {(cat) => (
          <ConfirmationDialog
            title={`Remove category ${cat.name}?`}
            confirmLabel="Remove category"
            cancelLabel="Keep category"
            confirm={async () => {
              if (await model.removeCategory(cat.id)) {
                removing.value = null;
                if (editing.peek() === cat.id) reset();
              }
            }}
            cancel={() => {
              if (!model.busy.peek()) removing.value = null;
            }}
            busy={model.busy.value}
            error={model.error.value}
          >
            <p>Your messages stay in their folders and become uncategorized.</p>
          </ConfirmationDialog>
        )}
      </Show>
    </section>
  );
}

/**
 * What a category does to new mail, as a small menu: forwarding, which only
 * owners and admins can set (ADR 0103). Members see nothing here.
 */
export function CategoryAutomationMenu({
  cat,
  model,
  automations,
}: {
  cat: Category;
  model: MailModel;
  automations: CategoryAutomationsModel;
}) {
  if (!automations.canManage.value) return null;
  const rules = automations.byCategory.value.get(cat.id) ?? [],
    summary = automationSummary(rules);
  return (
    <ActionMenu
      label={summary || "Automate"}
      class={`category-automation ${summary ? "is-set" : ""}`}
    >
      {(close) => (
        <>
          {model.classificationAvailable.value ? null : (
            <p class="automation-hint">Starts once automatic sorting is on.</p>
          )}
          <a href={automateCategoryHref(cat.id)} onClick={close}>
            <Forward size={14} aria-hidden="true" />
            Forward to an address…
          </a>
          {rules.length ? (
            <a href="/app/automations" onClick={close}>
              <Zap size={14} aria-hidden="true" />
              Manage automations
            </a>
          ) : null}
        </>
      )}
    </ActionMenu>
  );
}
