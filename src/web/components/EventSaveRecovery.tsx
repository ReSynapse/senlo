import { For, Show } from "@preact/signals/utils";
import { useSignal, useSignalEffect } from "@preact/signals";
import { ChevronDown } from "lucide-preact";
import type { EventCreationModel } from "../../core/models/event-creation.ts";
import { usePressed } from "../lib/pressed.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";

export function EventSaveRecovery({
  model,
  compact = false,
}: {
  model: EventCreationModel;
  compact?: boolean;
}) {
  const expanded = useSignal(false),
    pressed = usePressed();
  useSignalEffect(() => {
    const rows = model.records.value,
      error = model.error.value;
    if (error || rows.some((row) => !["created", "cancelled", "checking"].includes(row.state)))
      expanded.value = true;
  });
  return (
    <Show when={() => model.records.value.length > 0 || model.error.value}>
      <section
        aria-label="Event save recovery"
        aria-busy={model.busy.value}
        class={
          compact
            ? "event-save-recovery is-compact m-3 rounded-card border border-line bg-surface p-4"
            : "event-save-recovery px-6 pt-4"
        }
      >
        {compact ? (
          <button
            type="button"
            class="flex min-h-11 w-full items-center justify-between gap-3 text-left font-semibold"
            aria-expanded={expanded.value}
            onClick={() => (expanded.value = !expanded.value)}
          >
            Events to check ({model.records.value.length})
            <ChevronDown aria-hidden="true" size={16} class={expanded.value ? "rotate-180" : ""} />
          </button>
        ) : (
          <h2 class="text-base font-semibold">Events to check</h2>
        )}
        <Show when={() => !compact || expanded.value}>
          <div class="max-h-[35dvh] overflow-y-auto">
            <p class="mt-1 text-sm text-muted">
              These may not have saved. Check before trying again; nobody is invited.
            </p>
            <Show
              when={() => {
                const error = model.error.value;
                return error && !model.records.value.some((row) => row.error === error)
                  ? error
                  : null;
              }}
            >
              {(error) => (
                <div class="mt-2">
                  <Alert>{error}</Alert>
                </div>
              )}
            </Show>
            <Show when={() => model.status.value === "error"}>
              <Button
                variant="secondary"
                disabled={model.busy.value}
                busy={pressed.busy("refresh", model.busy.value)}
                onClick={() => void pressed.press("refresh", () => model.refresh())}
              >
                Check again
              </Button>
            </Show>
            <For each={model.records}>
              {(record) => (
                <div class="mt-3 border-t border-line pt-3">
                  <h3 class="break-words font-semibold">{record.input.title}</h3>
                  <p class="break-words text-sm text-muted">
                    {new Intl.DateTimeFormat(undefined, {
                      timeZone: record.input.timezone,
                      month: "short",
                      day: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                    }).formatRange(new Date(record.input.start), new Date(record.input.end))}
                  </p>
                  {record.input.location && (
                    <p class="break-words text-sm">{record.input.location}</p>
                  )}
                  {record.input.attendees && (
                    <p class="break-words text-sm">Who’s coming: {record.input.attendees}</p>
                  )}
                  <p role="status" class="my-2 text-sm">
                    {record.state === "created"
                      ? record.result?.event
                        ? "Event saved."
                        : "Event was saved and has since been removed."
                      : record.state === "cancelled"
                        ? "Save cancelled. No event was created."
                        : record.state === "checking"
                          ? "Checking…"
                          : record.state === "missing"
                            ? "No saved event found. Retry the same save or cancel it."
                            : "Not sure this event was saved. Check it before trying again."}
                  </p>
                  {record.error && (
                    <div class="mb-2">
                      <Alert>{record.error}</Alert>
                    </div>
                  )}
                  <div class="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      disabled={model.busy.value}
                      busy={pressed.busy(`check:${record.id}`, model.busy.value)}
                      onClick={() =>
                        void pressed.press(`check:${record.id}`, () => model.check(record.id))
                      }
                    >
                      Check
                    </Button>
                    {record.state === "missing" && (
                      <Button
                        disabled={model.busy.value}
                        busy={pressed.busy(`send:${record.id}`, model.busy.value)}
                        onClick={() =>
                          void pressed.press(`send:${record.id}`, () => model.send(record.id))
                        }
                      >
                        Try again
                      </Button>
                    )}
                    {record.state === "created" || record.state === "cancelled" ? (
                      <Button
                        variant="secondary"
                        disabled={model.busy.value}
                        onClick={() => model.dismiss(record.id)}
                      >
                        Dismiss
                      </Button>
                    ) : (
                      <Button
                        variant="secondary"
                        disabled={model.busy.value}
                        busy={pressed.busy(`cancel:${record.id}`, model.busy.value)}
                        onClick={() =>
                          void pressed.press(`cancel:${record.id}`, () => model.cancel(record.id))
                        }
                      >
                        Don’t save this event
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </For>
          </div>
        </Show>
      </section>
    </Show>
  );
}
