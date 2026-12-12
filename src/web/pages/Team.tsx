import { For, Show } from "@preact/signals/utils";
import { useComputed, useSignal, useSignalEffect } from "@preact/signals";
import type { TargetedEvent, TargetedSubmitEvent } from "preact";
import { INVITE_ROLES, type Role } from "../../core/contracts/organizations.ts";
import { Alert, Notice } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { ConfirmationDialog } from "../components/ConfirmationDialog.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { SelectField } from "../components/SelectField.tsx";
import { TextField } from "../components/TextField.tsx";
import { AddressGrants } from "../components/AddressGrants.tsx";
import { useServices } from "../services.ts";
import { surfaces } from "../lib/surfaces.ts";
import { useRefreshOnReturn } from "../lib/use-refresh-on-return.ts";

const ROLE_OPTIONS = INVITE_ROLES.map((role) => ({
  value: role,
  label: role[0]!.toUpperCase() + role.slice(1),
}));

export function Team() {
  const { organizations, session } = useServices();
  const invite = organizations.invite;
  const disabled = useComputed(
    () =>
      organizations.busy.value || organizations.status.value !== "ready" || session.pending.value,
  );
  const confirmation = useSignal<{ kind: "remove" | "cancel"; id: string; email: string } | null>(
    null,
  );
  const context = useComputed(
    () => `${session.user.value?.id ?? ""}:${organizations.activeId.value ?? ""}`,
  );
  useSignalEffect(() => {
    void context.value;
    confirmation.value = null;
  });
  async function confirm() {
    const pending = confirmation.peek(),
      key = context.peek();
    if (!pending) return;
    const ok =
      pending.kind === "remove"
        ? await organizations.removeMember(pending.id)
        : await organizations.cancelInvitation(pending.id);
    if (ok && context.peek() === key && confirmation.peek() === pending) confirmation.value = null;
  }

  useRefreshOnReturn(
    () => organizations.load(),
    () =>
      !organizations.busy.peek() &&
      organizations.status.peek() !== "loading" &&
      !session.pending.peek() &&
      !confirmation.peek(),
  );

  function onInvite(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    void invite.submit();
  }

  function onRole(memberId: string, previous: string) {
    return async (event: TargetedEvent<HTMLSelectElement>) => {
      const select = event.currentTarget;
      if (!(await organizations.changeRole(memberId, select.value as Role)))
        select.value = previous;
    };
  }

  return (
    <div class="flex flex-col gap-6">
      <PageHeader
        title="Team"
        description={<Show when={organizations.active}>{(org) => <>Members of {org.name}</>}</Show>}
      />
      <Show when={organizations.error}>{(message) => <Alert>{message}</Alert>}</Show>
      <Show when={() => organizations.status.value === "error"}>
        <div>
          <Button
            variant="secondary"
            disabled={organizations.busy.value || session.pending.value}
            onClick={() => void organizations.load()}
          >
            Try again
          </Button>
        </div>
      </Show>
      <Show when={organizations.notice}>{(message) => <Notice>{message}</Notice>}</Show>
      <Show when={confirmation}>
        {(pending) => (
          <ConfirmationDialog
            title={pending.kind === "remove" ? "Remove this member?" : "Cancel this invitation?"}
            confirmLabel={pending.kind === "remove" ? "Remove member" : "Cancel invitation"}
            cancelLabel={pending.kind === "remove" ? "Keep member" : "Keep invitation"}
            confirm={() => void confirm()}
            cancel={() => (confirmation.value = null)}
            busy={organizations.busy.value}
            disabled={disabled.value}
            error={organizations.error.value}
          >
            <p class="break-words">{pending.email}</p>
            <p class="text-muted">
              {pending.kind === "remove"
                ? "They will lose access to this workspace’s mail and calendar. Existing messages and events stay in the workspace."
                : "This invitation link will no longer let them join. You can send a new invitation later."}
            </p>
          </ConfirmationDialog>
        )}
      </Show>

      <Show when={() => surfaces.invitations && organizations.canManage.value}>
        <Card>
          <Show when={() => session.user.value && !session.user.value.emailVerified}>
            <p class="mb-3 text-sm text-muted">Confirm your email address to invite teammates.</p>
          </Show>
          <p class="mb-3 text-sm text-muted">
            Everyone you invite can read and manage this workspace’s mail, including its default
            inbox.
          </p>
          <form
            class="flex flex-col gap-3 sm:flex-row sm:items-end"
            onSubmit={onInvite}
            noValidate
            aria-label="Invite a teammate"
          >
            <div class="flex-1">
              <TextField
                label="Invite by email"
                type="email"
                value={invite.fields.email}
                error={invite.errors.value.email}
                disabled={disabled.value}
              />
            </div>
            <SelectField
              label="Role"
              value={invite.fields.role}
              options={ROLE_OPTIONS}
              disabled={disabled.value}
            />
            <Button
              type="submit"
              busy={invite.submitting.value}
              disabled={disabled.value || !session.user.value?.emailVerified}
            >
              Send invitation
            </Button>
          </form>
        </Card>
      </Show>

      {surfaces.people && <AddressGrants />}

      <section aria-label="Members" class="flex flex-col gap-2">
        <h2 class="text-sm font-medium text-muted">Members</h2>
        <ul class="divide-y divide-line rounded-card border border-line bg-surface">
          <For
            each={() => organizations.active.value?.members ?? []}
            getKey={(member) => member.id}
          >
            {(member) => {
              const isMe = member.userId === session.user.value?.id;
              const isOwner = member.role.split(",").includes("owner");
              return (
                <li class="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                  <div class="min-w-0">
                    <p class="font-medium">
                      {member.user.name} {isMe && <span class="text-sm text-muted">(you)</span>}
                    </p>
                    <p class="break-words text-sm text-muted">{member.user.email}</p>
                  </div>
                  <div class="flex items-center gap-2">
                    {organizations.canManage.value && !isOwner && !isMe ? (
                      <>
                        <select
                          aria-label={`Role for ${member.user.email}`}
                          value={member.role}
                          onChange={onRole(member.id, member.role)}
                          disabled={disabled.value}
                          class="h-10 rounded-control border border-line bg-surface px-3 text-sm text-ink"
                        >
                          {ROLE_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                        <Button
                          variant="danger"
                          disabled={disabled.value}
                          onClick={() =>
                            (confirmation.value = {
                              kind: "remove",
                              id: member.id,
                              email: member.user.email,
                            })
                          }
                        >
                          Remove
                        </Button>
                      </>
                    ) : (
                      <span class="text-sm capitalize text-muted">{member.role}</span>
                    )}
                  </div>
                </li>
              );
            }}
          </For>
        </ul>
      </section>

      <Show
        when={() =>
          (organizations.active.value?.invitations ?? []).some((item) => item.status === "pending")
        }
      >
        <section aria-label="Pending invitations" class="flex flex-col gap-2">
          <h2 class="text-sm font-medium text-muted">Pending invitations</h2>
          <ul class="divide-y divide-line rounded-card border border-line bg-surface">
            <For
              each={() =>
                (organizations.active.value?.invitations ?? []).filter(
                  (item) => item.status === "pending",
                )
              }
              getKey={(item) => item.id}
            >
              {(item) => (
                <li class="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                  <div class="min-w-0 flex-1">
                    <p class="break-words font-medium">{item.email}</p>
                    <p class="text-sm text-muted">
                      Invited as {item.role} · expires{" "}
                      {new Date(item.expiresAt).toLocaleDateString()}
                    </p>
                  </div>
                  <Show when={organizations.canManage}>
                    <Button
                      variant="ghost"
                      disabled={disabled.value}
                      onClick={() =>
                        (confirmation.value = { kind: "cancel", id: item.id, email: item.email })
                      }
                    >
                      Cancel
                    </Button>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
    </div>
  );
}
