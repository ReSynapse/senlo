import { For, Show } from "@preact/signals/utils";
import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals";
import type { TargetedSubmitEvent } from "preact";
import { AddressGrantsModel } from "../../core/models/address-grants.ts";
import type { AddressGrant } from "../../core/contracts/address-grants.ts";
import { useServices } from "../services.ts";
import { usePressed } from "../lib/pressed.ts";
import { Alert, Notice } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { Card } from "./Card.tsx";
import { ConfirmationDialog } from "./ConfirmationDialog.tsx";
import { SelectField } from "./SelectField.tsx";
import { TextField } from "./TextField.tsx";

const STATE_LABEL: Record<AddressGrant["state"], string> = {
  pending: "Invited",
  active: "Active",
  declined: "Declined",
  revoked: "Removed",
  expired: "Expired",
};

/** People with their own address on this workspace's domains (ADR 0190). Admins only. */
export function AddressGrants() {
  const { api, organizations, session } = useServices();
  const model = useModel(() => new AddressGrantsModel(api));
  const confirming = useSignal<AddressGrant | null>(null);
  const pressed = usePressed();
  useSignalEffect(() => {
    confirming.value = null;
    void model.load(organizations.activeId.value ?? null);
  });
  const domain = useComputed(
    () => model.listing.value?.domains.find((d) => d.id === model.fields.domainId.value)?.name,
  );
  const verified = useComputed(() => Boolean(session.user.value?.emailVerified));

  function onSubmit(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    void pressed.press("give", () => model.give());
  }

  return (
    <Show when={() => model.listing.value?.canManage}>
      <Card>
        <section aria-label="People" class="flex flex-col gap-4">
          <div>
            <h2 class="font-medium">People</h2>
            <p class="text-sm text-muted">
              Give someone their own address on your domain. Its mail is private to them: admins can
              remove the address but never read it.
            </p>
          </div>
          <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
          <Show when={model.notice}>{(message) => <Notice>{message}</Notice>}</Show>
          <Show
            when={() => (model.listing.value?.domains.length ?? 0) > 0}
            fallback={
              <p class="text-sm text-muted">
                Connect a domain in Domains first. People get addresses on it.
              </p>
            }
          >
            <Show when={() => !verified.value}>
              <p class="text-sm text-muted">Confirm your email address to invite people.</p>
            </Show>
            <Show when={model.atLimit}>
              <p class="text-sm text-muted">
                You can give up to {model.listing.value?.limit} addresses during the beta.
              </p>
            </Show>
            <form
              class="flex flex-col gap-3"
              onSubmit={onSubmit}
              noValidate
              aria-label="Give an address"
            >
              <div class="flex flex-col gap-3">
                <TextField
                  label="Name"
                  value={model.fields.name}
                  error={model.errors.value.name}
                  disabled={model.busy.value}
                />
                <TextField
                  label="Address"
                  value={model.fields.localPart}
                  error={model.errors.value.localPart}
                  suffix={domain.value ? `@${domain.value}` : undefined}
                  disabled={model.busy.value}
                />
              </div>
              <Show when={() => (model.listing.value?.domains.length ?? 0) > 1}>
                <SelectField
                  label="Domain"
                  value={model.fields.domainId}
                  options={(model.listing.value?.domains ?? []).map((d) => ({
                    value: d.id,
                    label: d.name,
                  }))}
                  disabled={model.busy.value}
                />
              </Show>
              <TextField
                label="Send invitation to"
                type="email"
                value={model.fields.email}
                error={model.errors.value.email}
                help="An email they already use. They sign in with their new address after accepting."
                disabled={model.busy.value}
              />
              <div>
                <Button
                  type="submit"
                  busy={pressed.busy("give", model.busy.value)}
                  disabled={!verified.value || model.atLimit.value || model.busy.value}
                >
                  Send invitation
                </Button>
              </div>
            </form>
          </Show>
          <Show when={() => (model.listing.value?.grants.length ?? 0) > 0}>
            <ul class="divide-y divide-line border-t border-line">
              <For each={() => model.listing.value?.grants ?? []} getKey={(grant) => grant.id}>
                {(grant) => (
                  <li class="flex flex-wrap items-center justify-between gap-3 py-3">
                    <div class="min-w-0">
                      <p class="break-words font-medium">{grant.address}</p>
                      <p class="break-words text-sm text-muted">
                        {grant.name} · {grant.email} · {STATE_LABEL[grant.state]}
                      </p>
                    </div>
                    <Show when={() => grant.state === "pending" || grant.state === "active"}>
                      <Button
                        variant="ghost"
                        disabled={model.busy.value}
                        onClick={() => (confirming.value = grant)}
                      >
                        {grant.state === "pending" ? "Cancel" : "Remove"}
                      </Button>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <Show when={confirming}>
            {(grant) => (
              <ConfirmationDialog
                title={
                  grant.state === "pending" ? "Cancel this invitation?" : "Remove this address?"
                }
                confirmLabel={grant.state === "pending" ? "Cancel invitation" : "Remove address"}
                cancelLabel={grant.state === "pending" ? "Keep invitation" : "Keep address"}
                confirm={() =>
                  void pressed
                    .press("revoke", () => model.revoke(grant.id))
                    .then((ok) => {
                      if (ok) confirming.value = null;
                    })
                }
                cancel={() => (confirming.value = null)}
                busy={model.busy.value}
                error={model.error.value}
              >
                <p class="break-words">{grant.address}</p>
                <p class="text-muted">
                  {grant.state === "pending"
                    ? "The invitation link stops working."
                    : `${grant.name} stops receiving and sending as this address and can no longer sign in with it. They keep the mail they already have. New mail to it goes to your catch-all inbox, if you set one.`}
                </p>
              </ConfirmationDialog>
            )}
          </Show>
        </section>
      </Card>
    </Show>
  );
}
