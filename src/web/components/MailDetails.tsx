import { useComputed, useModel } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import type { DetailName, MailDetail } from "../../core/contracts/mail-details.ts";
import { detailNames } from "../../core/contracts/mail-details.ts";
import { usableDetail } from "../../core/mail-details.ts";
import { MailDetailsModel } from "../../core/models/mail-details.ts";
import { useServices } from "../services.ts";
import { Button } from "./Button.tsx";
import { Alert } from "./Alert.tsx";
import { invoiceTaskReason } from "../../core/models/notion-task.ts";
import { compareDetailsCondition } from "../../core/mail-details.ts";
import { usePressed } from "../lib/pressed.ts";
const labels: Record<DetailName, string> = {
  title: "Title",
  projectReference: "Project reference",
  dueDate: "Due date",
  startsAt: "Meeting start",
  endsAt: "Meeting end",
  timezone: "Time zone",
  location: "Location",
};
export function MailDetails({
  mailId,
  locked,
  apply,
  captureEditor,
  condition,
}: {
  mailId: () => string | null;
  locked?: () => boolean;
  apply?: Partial<Record<DetailName, (value: string) => void>>;
  captureEditor?: () => () => boolean;
  condition?: () => import("../../core/contracts/mail-details.ts").MailDetailsCondition | null;
}) {
  const { api, session, organizations } = useServices();
  const context = useComputed(() => {
    const user = session.user.value,
      org = organizations.activeId.value,
      role = organizations.myRole.value,
      source = mailId(),
      status = session.status.value,
      pending = session.pending.value,
      orgStatus = organizations.status.value,
      switching = organizations.switching.value,
      revision = session.revision.value,
      isLocked = locked?.();
    return !isLocked &&
      user?.emailVerified &&
      org &&
      role &&
      source &&
      status === "signed-in" &&
      !pending &&
      orgStatus === "ready" &&
      !switching &&
      role.split(",").some((value) => ["owner", "admin"].includes(value.trim()))
      ? { key: `${user.id}:${org}:${role}:${revision}:${source}`, mailId: source }
      : null;
  });
  const model = useModel(() => new MailDetailsModel(api, context));
  const pressed = usePressed();
  const outcome = useComputed(() => {
    const predicate = condition?.(),
      evidence = model.receipt.value?.evidence;
    if (!predicate || !evidence) return null;
    // Receipt evidence has already been source-revalidated server-side. This is a dry-run hint only.
    return compareDetailsCondition(predicate, evidence);
  });
  return (
    <Show when={context}>
      <details class="my-4 border-y border-line py-3" aria-label="Mail facts">
        <summary class="cursor-pointer font-semibold">Mail facts</summary>
        <p class="my-2 text-sm text-muted">
          Review the source quotes before using a suggestion. Loading facts changes no messages or
          calendar events.
        </p>
        <div class="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            disabled={!model.canLoad.value}
            busy={pressed.busy("load", model.busy.value)}
            onClick={() => void pressed.press("load", () => model.load())}
          >
            Load mail facts
          </Button>
          <Show when={() => !!model.receipt.value || model.unconfirmed.value}>
            <Button
              variant="secondary"
              disabled={model.busy.value}
              busy={pressed.busy("check", model.busy.value)}
              onClick={() => void pressed.press("check", () => model.check())}
            >
              Check mail facts
            </Button>
          </Show>
        </div>
        <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
        <Show when={() => model.unconfirmed.value && !model.busy.value}>
          <p role="status" class="mt-2 text-sm">
            We couldn't confirm the analysis. Check it before trying again.
          </p>
        </Show>
        <Show when={model.receipt}>
          {(receipt) => (
            <div class="mt-3 space-y-3">
              <Show when={() => receipt.state !== "ready"}>
                <p role="status" class="text-sm">
                  {invoiceTaskReason(receipt.reason)}
                </p>
              </Show>
              <Show when={outcome}>
                {(value) => (
                  <p role="status" class="text-sm">
                    {value.outcome === "match"
                      ? "Fact conditions match. Live copies still require review."
                      : value.outcome === "no_match"
                        ? "Fact conditions do not match."
                        : "Fact conditions are unknown."}
                  </p>
                )}
              </Show>
              {detailNames.map((name) => (
                <Show<MailDetail | null | undefined>
                  key={name}
                  when={() => receipt.evidence?.facts[name]}
                >
                  {(fact) => (
                    <div class="space-y-1">
                      <p class="text-sm">
                        <strong>{labels[name]}:</strong> {fact.value}
                      </p>
                      <blockquote class="break-words text-sm text-muted">
                        “{fact.literal.text}”
                      </blockquote>
                      {!usableDetail(fact) ? (
                        <p class="text-sm text-muted">Uncertain. Enter this field yourself.</p>
                      ) : apply?.[name] ? (
                        <Button
                          variant="secondary"
                          disabled={model.busy.value}
                          busy={pressed.busy(name, model.busy.value)}
                          onClick={() => {
                            const guard = captureEditor?.() ?? (() => true);
                            void pressed.press(name, () => model.apply(name, apply[name]!, guard));
                          }}
                        >
                          Use {labels[name].toLowerCase()}
                        </Button>
                      ) : null}
                    </div>
                  )}
                </Show>
              ))}
            </div>
          )}
        </Show>
        <Show when={model.notice}>
          {(message) => (
            <p role="status" class="mt-2 text-sm">
              {message}
            </p>
          )}
        </Show>
      </details>
    </Show>
  );
}
