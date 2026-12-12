import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals";
import { OnboardingModel } from "../../core/models/onboarding.ts";
import { formatStorageBytes, SERVICE_POLICY } from "../../core/contracts/service-policy.ts";
import { useServices } from "../services.ts";
import { TextField } from "./TextField.tsx";
import { Button } from "./Button.tsx";
import { Alert } from "./Alert.tsx";
import { Loading } from "./Loading.tsx";
export function PublicMailbox({
  reloadMail,
  inline = false,
}: {
  reloadMail: () => Promise<unknown>;
  /** Inside a settings page: align with its content instead of centring a card. */
  inline?: boolean;
}) {
  const { api, session, organizations } = useServices();
  const context = useComputed(() => {
    const account = session.user.value?.id,
      workspace = organizations.activeId.value,
      signedIn = session.status.value === "signed-in",
      pending = session.pending.value,
      switching = organizations.busy.value;
    return account && workspace && signedIn && !pending && !switching
      ? `${account}:${workspace}`
      : null;
  });
  const model = useModel(() => new OnboardingModel(api, context));
  // The address reserved at signup was just created: show its inbox (ADR 0172).
  useSignalEffect(() => {
    if (model.autoClaimed.value) void reloadMail();
  });
  const refreshing = useSignal(false),
    creating = useSignal(false);
  async function refresh() {
    const key = context.peek();
    refreshing.value = true;
    try {
      if ((await model.load()) && key && key === context.peek()) await reloadMail();
    } finally {
      refreshing.value = false;
    }
  }
  return (
    <section
      aria-label="Your address"
      class={inline ? "w-full space-y-4" : "mx-auto w-full max-w-xl space-y-4 px-6 py-8"}
    >
      {model.status.value === "loading" && !refreshing.value ? (
        <Loading label="Checking your address…" />
      ) : null}
      {model.error.value ? <Alert>{model.error.value}</Alert> : null}
      {model.reserved.value && model.busy.value && !creating.value ? (
        <Loading label={`Setting up ${model.reserved.value}@${model.domain.value}…`} />
      ) : model.domain.value && model.canCreate.value ? (
        <>
          <h2 class={inline ? "text-base font-semibold" : "text-2xl font-semibold tracking-tight"}>
            Choose your address
          </h2>
          <p class="text-sm text-muted">
            Use this address for your mail. You can connect or buy a custom domain later.
          </p>
          {!session.user.value?.emailVerified ? (
            <p class="text-sm">
              Verify your recovery email first.{" "}
              <a href="/verify-email" class="text-accent underline">
                Resend verification email
              </a>
            </p>
          ) : null}
          <form
            class="space-y-4"
            onSubmit={async (e) => {
              e.preventDefault();
              const key = context.peek();
              creating.value = true;
              try {
                if ((await model.claim()) && key && key === context.peek()) await reloadMail();
              } finally {
                creating.value = false;
              }
            }}
          >
            <TextField
              label="Address name"
              value={model.alias}
              disabled={model.busy.value || model.uncertain.value}
              autoComplete="username"
              placeholder="your.name"
            />
            <p class="break-all text-sm" aria-live="polite">
              {model.alias.value.trim().toLowerCase() || "your.name"}@{model.domain.value}
            </p>
            <p class="text-sm text-muted">This address is permanent.</p>
            <Button
              type="submit"
              busy={model.busy.value}
              disabled={model.uncertain.value || !session.user.value?.emailVerified}
            >
              Create address
            </Button>
          </form>
        </>
      ) : null}
      {model.mailbox.value ? (
        <>
          <h2 class={inline ? "text-base font-semibold" : "text-lg font-semibold"}>
            Your default address
          </h2>
          <p class="break-all">{model.mailbox.value.address}</p>
          {model.domain.value ? (
            <p class="text-sm text-muted">
              You can send {model.dailySendLimit.value} messages per rolling 24 hours, with up to 10
              recipients each, and keep {formatStorageBytes(SERVICE_POLICY.workspaceStorageBytes)}{" "}
              of mail and files.
            </p>
          ) : null}
        </>
      ) : null}
      {model.status.value === "error" || model.uncertain.value || refreshing.value ? (
        <>
          <p class="text-sm text-muted">
            Refresh to check whether your address was saved before trying again.
          </p>
          <Button
            variant="secondary"
            busy={refreshing.value}
            disabled={model.busy.value}
            onClick={() => void refresh()}
          >
            Refresh address
          </Button>
        </>
      ) : null}
      {/* In settings the rail already refreshes the inbox. */}
      {model.mailbox.value && !inline ? (
        <Button variant="secondary" onClick={() => void reloadMail()}>
          Refresh inbox
        </Button>
      ) : null}
      {model.status.value === "ready" && !model.mailbox.value && !model.canCreate.value ? (
        <p class="text-sm text-muted">
          {inline
            ? "Connect a domain below to create your address."
            : "Connect a domain in Domains to create your address."}
        </p>
      ) : null}
    </section>
  );
}
