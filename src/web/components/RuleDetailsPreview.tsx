import { useId } from "preact/hooks";
import { useComputed, useModel } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import type { ForwardRule } from "../../core/contracts/mail-forwarding.ts";
import { MailDetailSourcesModel } from "../../core/models/mail-detail-sources.ts";
import { useServices } from "../services.ts";
import { MailDetails } from "./MailDetails.tsx";
import { Button } from "./Button.tsx";
import { Alert } from "./Alert.tsx";
export function RuleDetailsPreview({ rule }: { rule: ForwardRule }) {
  const { api, session, organizations } = useServices();
  const prefix = useId();
  const context = useComputed(() => {
    const user = session.user.value,
      org = organizations.activeId.value,
      role = organizations.myRole.value,
      status = session.status.value,
      pending = session.pending.value,
      revision = session.revision.value;
    return user?.emailVerified && org && role && status === "signed-in" && !pending
      ? {
          key: `${user.id}:${org}:${role}:${revision}:${rule.id}:${rule.revision}`,
          mailboxId: rule.mailboxId,
        }
      : null;
  });
  const sources = useModel(() => new MailDetailSourcesModel(api, context));
  return (
    <section
      class="mt-3 border-t border-line pt-3"
      aria-label={`Test fact conditions ${rule.name}`}
    >
      <p class="text-sm">
        Saved fact conditions:{" "}
        {rule.conditions.details?.project &&
          `project ${rule.conditions.details.project.comparison} ${rule.conditions.details.project.value}`}
        {rule.conditions.details?.project && rule.conditions.details?.dueDate ? "; " : ""}
        {rule.conditions.details?.dueDate &&
          `due date ${rule.conditions.details.dueDate.comparison} ${rule.conditions.details.dueDate.value}`}
      </p>
      <label for={`${prefix}-source`} class="mt-2 flex flex-col gap-1 text-sm">
        Test source message
        <select
          id={`${prefix}-source`}
          class="min-h-11 rounded-control border border-line bg-surface px-3 text-ink"
          value={sources.selected.value}
          disabled={sources.busy.value}
          onChange={(e) => (sources.selected.value = e.currentTarget.value)}
        >
          <option value="">Choose a message</option>
          <For each={sources.messages} getKey={(message) => message.id}>
            {(message) => <option value={message.id}>{message.subject || "(No subject)"}</option>}
          </For>
        </select>
      </label>
      <Show when={sources.error}>{(message) => <Alert>{message}</Alert>}</Show>
      <Button variant="secondary" disabled={sources.busy.value} onClick={() => void sources.load()}>
        Refresh test messages
      </Button>
      <Show when={sources.cursor}>
        <Button
          variant="secondary"
          disabled={sources.busy.value}
          onClick={() => void sources.load(true)}
        >
          More test messages
        </Button>
      </Show>
      <MailDetails
        mailId={() => sources.selected.value || null}
        condition={() => rule.conditions.details ?? null}
      />
    </section>
  );
}
