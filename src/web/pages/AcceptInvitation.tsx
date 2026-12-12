import { useModel, useSignal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { Show } from "@preact/signals/utils";
import { useLocation, useRoute } from "preact-iso";
import { InvitationModel } from "../../core/models/invitation.ts";
import { validInvitationId } from "../../core/auth/invitation-link.ts";
import { Alert } from "../components/Alert.tsx";
import { Button, BUTTON_CLASSES } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { withNext } from "../lib/navigation.ts";
import { useServices } from "../services.ts";
import { Loading } from "../components/Loading.tsx";

export function AcceptInvitation() {
  const { session, auth, organizationPort, organizations } = useServices();
  const { params } = useRoute();
  const { route, url } = useLocation();
  const target = useSignal<string | null>(params.id ?? null);
  const invitation = useModel(
    () => new InvitationModel(organizationPort, target, session, organizations),
  );
  useEffect(() => {
    target.value = params.id ?? null;
  }, [params.id, target]);

  async function accept() {
    const account = session.user.peek()?.id,
      id = target.peek();
    if (await invitation.accept()) {
      if (
        session.user.peek()?.id === account &&
        target.peek() === id &&
        invitation.status.peek() === "accepted" &&
        !session.pending.peek() &&
        organizations.status.peek() === "ready" &&
        organizations.activeId.peek()
      )
        route("/app");
    }
  }

  const status = session.status.value;
  if (status === "unknown") return <Loading label="Checking your session…" />;

  return (
    <div class="mx-auto max-w-md">
      <Card>
        <h1 class="mb-3 text-xl font-semibold">Join an organization</h1>
        {params.id && validInvitationId(params.id) ? (
          <p class="mb-4 text-sm text-muted">
            Using the mobile app?{" "}
            <a
              class="text-accent underline"
              href={`senlo://accept-invitation/${encodeURIComponent(params.id)}`}
            >
              Open in the app
            </a>
          </p>
        ) : null}
        {status !== "signed-in" ? (
          <div class="flex flex-col gap-3 text-sm">
            <p>Sign in or create an account with the address this invitation was sent to.</p>
            <div class="flex gap-2">
              <a href={withNext("/sign-up", url)} class={BUTTON_CLASSES.primary}>
                Create account
              </a>
              <a href={withNext("/sign-in", url)} class={BUTTON_CLASSES.secondary}>
                Sign in
              </a>
            </div>
          </div>
        ) : !session.user.value?.emailVerified ? (
          <div class="flex flex-col gap-3 text-sm">
            <p role="status">
              Confirm your email address first: open the link we sent to {session.user.value?.email}
              , then come back to this page. Invitations can only be accepted from a confirmed
              address.
            </p>
            <Show when={() => session.error.value || invitation.error.value}>
              {(message) => <Alert>{message}</Alert>}
            </Show>
            <Show when={invitation.notice}>{(message) => <p role="status">{message}</p>}</Show>
            <div class="flex flex-wrap gap-2">
              <Button
                busy={invitation.verificationPending.value}
                disabled={session.pending.value}
                onClick={() => void invitation.sendVerification(auth, url)}
              >
                Send verification email
              </Button>
              <Button
                variant="secondary"
                disabled={session.pending.value || invitation.verificationPending.value}
                onClick={() => void session.refresh({ fresh: true })}
              >
                Refresh verification
              </Button>
            </div>
          </div>
        ) : (
          <div class="flex flex-col gap-4 text-sm">
            <Show when={() => invitation.status.value === "loading"}>
              <Loading label="Loading invitation…" />
            </Show>
            <Show when={invitation.invitation}>
              {(details) => (
                <p class="break-words">
                  {details.inviterEmail} invited {details.email} to join{" "}
                  <strong>{details.organizationName}</strong> as {details.role}.
                </p>
              )}
            </Show>
            <Show when={invitation.invitation}>
              <p class="text-muted">
                Joining gives you access to this workspace’s shared mail and calendar. Your personal
                workspace stays separate.
              </p>
            </Show>
            <Show when={invitation.error}>{(message) => <Alert>{message}</Alert>}</Show>
            <Show when={invitation.notice}>{(message) => <p role="status">{message}</p>}</Show>
            <Show when={() => invitation.status.value === "error"}>
              <Button
                variant="secondary"
                disabled={session.pending.value}
                onClick={() => void invitation.load()}
              >
                Retry invitation
              </Button>
            </Show>
            <Show when={() => invitation.status.value === "accepted"}>
              <p role="status">You joined the workspace.</p>
              <Show when={() => organizations.status.value === "error"}>
                <Button
                  variant="secondary"
                  disabled={organizations.busy.value || session.pending.value}
                  onClick={() => void organizations.load()}
                >
                  Refresh workspaces
                </Button>
              </Show>
              <a href="/app" class="text-accent underline">
                Open inbox
              </a>
            </Show>
            <Show when={() => invitation.status.value === "declined"}>
              <p role="status">Invitation declined.</p>
            </Show>
            <Show when={() => invitation.status.value === "ready"}>
              <div class="flex flex-wrap gap-2">
                <Button
                  busy={invitation.busy.value}
                  disabled={!invitation.canAct.value}
                  onClick={() => void accept()}
                >
                  Accept and join
                </Button>
                <Button
                  variant="secondary"
                  disabled={!invitation.canAct.value}
                  onClick={() => void invitation.decline()}
                >
                  Decline
                </Button>
              </div>
            </Show>
          </div>
        )}
      </Card>
    </div>
  );
}
