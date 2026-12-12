import { Show } from "@preact/signals/utils";
import { useModel, useSignalEffect } from "@preact/signals";
import { WorkspaceAiModel } from "../../core/models/workspace-ai.ts";
import { useServices } from "../services.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { Card } from "./Card.tsx";

/** Workspace switch for sending mail to AI (ADR 0176). Admins change it. */
export function WorkspaceAi() {
  const { api, organizations } = useServices();
  const model = useModel(() => new WorkspaceAiModel(api));
  useSignalEffect(() => {
    void model.load(organizations.activeId.value ?? null);
  });
  return (
    <Show when={model.setting}>
      {(setting) => (
        <Card>
          <section aria-label="AI for mail" class="flex flex-col gap-3">
            <div class="flex flex-wrap items-center justify-between gap-3">
              <h2 class="font-medium">AI for mail {setting.mailAi ? "is on" : "is off"}</h2>
              <Show when={() => setting.canChange}>
                <Button
                  variant="secondary"
                  busy={model.busy.value}
                  onClick={() => void model.set(!setting.mailAi)}
                >
                  {setting.mailAi ? "Turn off" : "Turn on"}
                </Button>
              </Show>
            </div>
            <p class="text-sm text-muted">
              {setting.mailAi
                ? "New mail is sorted into categories and checked for spam, and you can pull out details and next steps. Message text goes to Cloudflare Workers AI; attachments never do."
                : "No message text goes to AI. New mail stays uncategorized, only blocked senders and floods go to Spam, and forwarding rules that need a category or details send no copy. You can still pick categories yourself."}
            </p>
            <Show when={() => !setting.canChange}>
              <p class="text-sm text-muted">This can't be changed from this account.</p>
            </Show>
            <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
          </section>
        </Card>
      )}
    </Show>
  );
}
