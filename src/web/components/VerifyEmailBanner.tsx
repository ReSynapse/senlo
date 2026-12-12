import { useSignal } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { useEffect } from "preact/hooks";
import { errorMessage } from "../../core/api/client.ts";
import { useServices } from "../services.ts";
import { Alert } from "./Alert.tsx";

/** Shown until the signed-in user confirms their address. */
export function VerifyEmailBanner() {
  const { session, auth } = useServices();
  const state = useSignal<"idle" | "sending" | "sent" | string>("idle");
  const checking = useSignal(false),
    unconfirmed = useSignal(false);

  // The link usually opens in another tab; check again when this one returns.
  useEffect(() => {
    const check = () => {
      if (document.visibilityState === "visible") void session.refreshVerification();
    };
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, [session]);

  async function confirmed() {
    checking.value = true;
    unconfirmed.value = false;
    try {
      await session.refreshVerification();
      unconfirmed.value = Boolean(session.user.peek() && !session.user.peek()!.emailVerified);
    } finally {
      checking.value = false;
    }
  }

  async function resend() {
    const email = session.user.peek()?.email;
    if (!email) return;
    state.value = "sending";
    try {
      await auth.sendVerificationEmail(email, "/app?verified=1");
      state.value = "sent";
    } catch (error) {
      state.value = errorMessage(error);
    }
  }

  return (
    <Show when={() => session.user.value && !session.user.value.emailVerified}>
      <div role="status" class="verify-banner">
        <div class="verify-banner-inner">
          <p>
            <span>Confirm your email address: we sent a link to {session.user.value?.email}.</span>
            <span class="verify-banner-actions">
              <Show
                when={() => state.value === "sent"}
                fallback={
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={state.value === "sending"}
                    aria-busy={state.value === "sending" || undefined}
                    onClick={() => void resend()}
                  >
                    Send it again
                  </button>
                }
              >
                <span class="text-muted">Sent. Check your inbox.</span>
              </Show>
              <button
                type="button"
                class="quiet-button"
                disabled={session.pending.value || checking.value}
                aria-busy={checking.value || undefined}
                onClick={() => void confirmed()}
              >
                I've confirmed it
              </button>
            </span>
            <Show when={unconfirmed}>
              <span class="text-muted">Not confirmed yet. Open the link, then try again.</span>
            </Show>
          </p>
          <Show when={() => !["idle", "sending", "sent"].includes(state.value)}>
            <Alert>{state.value}</Alert>
          </Show>
        </div>
      </div>
    </Show>
  );
}
