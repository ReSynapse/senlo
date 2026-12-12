import { useId } from "preact/hooks";
import { Show } from "@preact/signals/utils";
import type { Signal } from "@preact/signals";
import type { z } from "zod";
import type { forwardConditionsSchema } from "../../core/contracts/mail-forwarding.ts";
import type { MailDetailsCondition } from "../../core/contracts/mail-details.ts";
const field =
  "min-h-11 w-full rounded-control border border-line bg-surface px-3 py-2 text-base text-ink";
export function DetailsConditions({
  conditions,
  disabled,
}: {
  conditions: Signal<z.input<typeof forwardConditionsSchema>>;
  disabled: boolean;
}) {
  const prefix = useId();
  function update(key: "project" | "dueDate", value: MailDetailsCondition[typeof key]) {
    const next = {
      project: conditions.peek().details?.project ?? null,
      dueDate: conditions.peek().details?.dueDate ?? null,
      [key]: value,
    };
    conditions.value = {
      ...conditions.peek(),
      details: next.project || next.dueDate ? next : null,
    };
  }
  return (
    <fieldset class="space-y-3 border-t border-line pt-4" disabled={disabled}>
      <legend class="pt-4 font-semibold">Extracted facts</legend>
      <p class="text-sm text-muted">
        All enabled facts must match. Uncertain facts never match; live copies require review.
      </p>
      <label class="flex min-h-11 items-center gap-2">
        <input
          type="checkbox"
          checked={!!conditions.value.details?.project}
          onChange={(e) =>
            update(
              "project",
              e.currentTarget.checked ? { comparison: "contains", value: "" } : null,
            )
          }
        />
        Require a project reference
      </label>
      <Show<MailDetailsCondition["project"] | undefined>
        when={() => conditions.value.details?.project}
      >
        {(project) => (
          <div class="grid gap-3 sm:grid-cols-2">
            <label for={`${prefix}-project-comparison`} class="space-y-1 text-sm">
              Project comparison
              <select
                id={`${prefix}-project-comparison`}
                class={field}
                value={project.comparison}
                onChange={(e) =>
                  update("project", {
                    ...project,
                    comparison: e.currentTarget.value as "eq" | "neq" | "contains",
                  })
                }
              >
                <option value="contains">Contains</option>
                <option value="eq">Equals</option>
                <option value="neq">Does not equal</option>
              </select>
            </label>
            <label for={`${prefix}-project-reference`} class="space-y-1 text-sm">
              Project reference
              <input
                id={`${prefix}-project-reference`}
                class={field}
                required
                maxLength={200}
                value={project.value}
                onInput={(e) => update("project", { ...project, value: e.currentTarget.value })}
              />
            </label>
          </div>
        )}
      </Show>
      <label class="flex min-h-11 items-center gap-2">
        <input
          type="checkbox"
          checked={!!conditions.value.details?.dueDate}
          onChange={(e) =>
            update("dueDate", e.currentTarget.checked ? { comparison: "before", value: "" } : null)
          }
        />
        Require a due date
      </label>
      <Show<MailDetailsCondition["dueDate"] | undefined>
        when={() => conditions.value.details?.dueDate}
      >
        {(date) => (
          <div class="grid gap-3 sm:grid-cols-2">
            <label for={`${prefix}-date-comparison`} class="space-y-1 text-sm">
              Due date comparison
              <select
                id={`${prefix}-date-comparison`}
                class={field}
                value={date.comparison}
                onChange={(e) =>
                  update("dueDate", {
                    ...date,
                    comparison: e.currentTarget.value as "eq" | "neq" | "before" | "after",
                  })
                }
              >
                <option value="before">Before</option>
                <option value="after">After</option>
                <option value="eq">On</option>
                <option value="neq">Not on</option>
              </select>
            </label>
            <label for={`${prefix}-due-date`} class="space-y-1 text-sm">
              Due date
              <input
                id={`${prefix}-due-date`}
                class={field}
                type="date"
                required
                value={date.value}
                onInput={(e) => update("dueDate", { ...date, value: e.currentTarget.value })}
              />
            </label>
          </div>
        )}
      </Show>
    </fieldset>
  );
}
