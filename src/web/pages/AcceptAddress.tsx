import { useModel } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { Show } from "@preact/signals/utils";
import { useLocation, useRoute } from "preact-iso";
import { AddressGrantReviewModel } from "../../core/models/address-grants.ts";
import { Alert } from "../components/Alert.tsx";
import { Button, BUTTON_CLASSES } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { Loading } from "../components/Loading.tsx";
import { withNext } from "../lib/navigation.ts";
import { useServices } from "../services.ts";

/** `/accept-address/<id>`: the invited person accepts the address they were given (ADR 0190). */
export function AcceptAddress() {
  const { api, auth, session, organizations } = useServices();
  const { params } = useRoute();
  const { route, url } = useLocation();
  const model = useModel(() => new AddressGrantReviewModel(api, session));
  useEffect(() => {
    void model.load(params.id ?? null);
  }, [params.id, model]);

  async function accept() {
    const account = session.user.peek()?.id;
    if (!(await model.accept())) return;
    const home = model.result.peek()?.organizationId;
    // Open the person's own workspace, where the new address lives.
    if (home && session.user.peek()?.id === account && (await organizations.switchTo(home)))
      route("/app");
  }

  const status = session.status.value;
  if (status === "unknown") return <Loading label="Checking your session…" />;

  return (
    <div class="mx-auto max-w-md">
      <Card>
        <h1 class="mb-3 text-xl font-semibold">Your new address</h1>
        {status !== "signed-in" ? (
          <div class="flex flex-col gap-3 text-sm">
            <p>Create an account or sign in with the email this invitation was sent to.</p>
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
              Confirm your email first: open the link we sent to {session.user.value?.email}, then
              come back here.
            </p>
            <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
            <Show when={model.notice}>{(message) => <p role="status">{message}</p>}</Show>
            <div class="flex flex-wrap gap-2">
              <Button
                busy={model.verificationPending.value}
                disabled={session.pending.value}
                onClick={() => void model.sendVerification(auth, url)}
              >
                Send verification email
              </Button>
              <Button
                variant="secondary"
                disabled={session.pending.value || model.verificationPending.value}
                onClick={() => void session.refresh({ fresh: true })}
              >
                Refresh verification
              </Button>
            </div>
          </div>
        ) : (
          <div class="flex flex-col gap-4 text-sm">
            <Show when={() => model.status.value === "loading"}>
              <Loading label="Loading invitation…" />
            </Show>
            <Show when={model.review}>
              {(details) => (
                <>
                  <p class="break-words">
                    {details.inviter} from <strong>{details.workspace}</strong> gave you{" "}
                    <strong>{details.address}</strong>.
                  </p>
                  <p class="text-muted">
                    Its mail is private to you and lives in your own workspace. You can sign in with
                    this address. If {details.workspace} removes it, you keep the mail you already
                    have.
                  </p>
                </>
              )}
            </Show>
            <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
            <Show when={() => model.status.value === "error"}>
              <Button variant="secondary" onClick={() => void model.load()}>
                Try again
              </Button>
            </Show>
            <Show when={() => model.status.value === "accepted"}>
              <p role="status">{model.result.value?.address} is yours.</p>
              <a href="/app" class="text-accent underline">
                Open inbox
              </a>
            </Show>
            <Show when={() => model.status.value === "declined"}>
              <p role="status">Invitation declined.</p>
            </Show>
            <Show when={() => model.status.value === "ready"}>
              <div class="flex flex-wrap gap-2">
                <Button busy={model.busy.value} onClick={() => void accept()}>
                  Accept address
                </Button>
                <Button
                  variant="secondary"
                  disabled={model.busy.value}
                  onClick={() => void model.decline()}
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
