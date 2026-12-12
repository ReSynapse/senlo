import { Show } from "@preact/signals/utils";
import { useId } from "preact/hooks";
import {
  notionFieldRoles,
  type NotionDestinationModel,
} from "../../core/models/notion-destination.ts";
import { Alert, Notice } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { TextField } from "./TextField.tsx";
import { usePressed } from "../lib/pressed.ts";

export function NotionDestination({ model }: { model: NotionDestinationModel }) {
  const prefix = useId();
  const pressed = usePressed();
  return (
    <section aria-label="Choose Notion task destination" class="flex flex-col gap-4">
      <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
      <Show when={model.notice}>{(message) => <Notice>{message}</Notice>}</Show>
      <Show when={model.stale}>
        <Button
          variant="secondary"
          disabled={model.busy.value}
          busy={pressed.busy("refresh", model.busy.value)}
          onClick={() => void pressed.press("refresh", () => model.refresh())}
        >
          Refresh destination status
        </Button>
      </Show>
      <Show when={model.canConfigure}>
        <form
          class="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void pressed.press("search", () => model.search());
          }}
        >
          <TextField
            label="Search shared Notion databases"
            value={model.query}
            disabled={model.busy.value}
          />
          <p class="text-sm text-muted">
            Only databases shared with this connection can be selected.
          </p>
          <div>
            <Button
              type="submit"
              variant="secondary"
              disabled={!model.canManage.value}
              busy={pressed.busy("search", model.busy.value)}
            >
              Find databases
            </Button>
          </div>
        </form>
        <Show when={() => model.sources.value.length > 0}>
          <ul aria-label="Shared Notion databases" class="flex flex-col items-start gap-2">
            {model.sources.value.map((source) => (
              <li key={source.id}>
                <Button
                  variant="secondary"
                  disabled={!model.canManage.value}
                  busy={pressed.busy(`use:${source.id}`, model.busy.value)}
                  onClick={() =>
                    void pressed.press(`use:${source.id}`, () => model.inspect(source.id))
                  }
                >
                  Use {source.name}
                </Button>
              </li>
            ))}
          </ul>
        </Show>
        <Show when={model.nextCursor}>
          <div>
            <Button
              variant="secondary"
              disabled={!model.canLoadMore.value}
              busy={pressed.busy("more", model.busy.value)}
              onClick={() => void pressed.press("more", () => model.search(true))}
            >
              Load more databases
            </Button>
          </div>
        </Show>
        <Show when={() => model.complete.value && model.sources.value.length === 0}>
          <p class="text-sm text-muted">
            No matching databases found. Share a task database with the connection, then search
            again.
          </p>
        </Show>
        <details class="text-sm">
          <summary class="cursor-pointer text-muted">Use a data source ID</summary>
          <div class="mt-3 flex flex-col gap-3">
            <TextField
              label="Notion data source ID"
              value={model.dataSourceId}
              disabled={model.busy.value}
            />
            <p class="text-muted">
              Use the database’s data source ID if search has not found it yet.
            </p>
            <div>
              <Button
                variant="secondary"
                disabled={!model.canManage.value}
                busy={pressed.busy("inspect", model.busy.value)}
                onClick={() => void pressed.press("inspect", () => model.inspect())}
              >
                Inspect database
              </Button>
            </div>
          </div>
        </details>
        <Show when={model.inspected}>
          {(source) => (
            <>
              <h3 class="font-semibold">Map fields in {source.name}</h3>
              <p class="text-sm text-muted">
                Use a URL property for the email link and a dedicated text property for the recovery
                reference. The reference lets us find a task after a lost response.
              </p>
              <Show when={() => !model.review.value}>
                <form
                  aria-label="Notion destination fields"
                  class="flex flex-col gap-4"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void model.form.submit();
                  }}
                >
                  {notionFieldRoles.map((role) => {
                    const selected = model.form.fields[role.key].value,
                      options = source.properties.filter((property) => property.type === role.type),
                      fieldId = `${prefix}-${role.key}`;
                    const fieldError = model.form.errors.value[role.key];
                    return (
                      <div key={role.key} class="flex flex-col gap-1.5">
                        <label for={fieldId} class="text-sm font-medium">
                          {role.label}
                          {role.required ? " (required)" : ""}
                        </label>
                        <select
                          id={fieldId}
                          class="h-10 rounded-control border border-line bg-surface px-3 text-sm text-ink"
                          value={selected ?? ""}
                          disabled={model.busy.value}
                          aria-invalid={fieldError ? true : undefined}
                          aria-describedby={fieldError ? `${fieldId}-error` : undefined}
                          onChange={(event) => {
                            model.form.fields[role.key].value =
                              event.currentTarget.value || (role.required ? "" : null);
                          }}
                        >
                          <option value="">
                            {role.required ? "Choose a property" : "Not included"}
                          </option>
                          {selected && !options.some((property) => property.id === selected) && (
                            <option value={selected} disabled>
                              Unavailable property — choose again
                            </option>
                          )}
                          {options.map((property) => (
                            <option key={property.id} value={property.id}>
                              {property.name}
                            </option>
                          ))}
                        </select>
                        {fieldError && (
                          <p id={`${fieldId}-error`} class="form-error">
                            {fieldError}
                          </p>
                        )}
                      </div>
                    );
                  })}
                  <div>
                    <Button type="submit" disabled={!model.canManage.value}>
                      Review destination
                    </Button>
                  </div>
                </form>
              </Show>
            </>
          )}
        </Show>
        <Show when={model.review}>
          {(pending) => (
            <section
              aria-label="Review Notion destination"
              class="flex flex-col gap-3 border-t border-line pt-4"
            >
              <h3 class="font-semibold">Review {pending.source.name}</h3>
              <dl class="grid grid-cols-2 gap-2 text-sm">
                {notionFieldRoles.map((role) => (
                  <>
                    <dt key={`${role.key}-label`} class="text-muted">
                      {role.label}
                    </dt>
                    <dd key={role.key}>
                      {pending.source.properties.find(
                        (property) => property.id === pending.body.fields[role.key],
                      )?.name ?? "Not included"}
                    </dd>
                  </>
                ))}
              </dl>
              <p class="text-sm text-muted">
                Saving these fields lets you create tasks from mail you choose. Existing mail is
                never copied automatically.
              </p>
              <div class="flex flex-wrap gap-2">
                <Button
                  disabled={!model.canSave.value}
                  busy={pressed.busy("save", model.busy.value)}
                  onClick={() => void pressed.press("save", () => model.save())}
                >
                  Save task destination
                </Button>
                <Button variant="secondary" disabled={model.busy.value} onClick={model.editReview}>
                  Change fields
                </Button>
              </div>
            </section>
          )}
        </Show>
      </Show>
      <Show when={model.canPause}>
        <div>
          <Button variant="secondary" onClick={() => void model.pause()}>
            Pause task creation
          </Button>
        </div>
      </Show>
    </section>
  );
}
