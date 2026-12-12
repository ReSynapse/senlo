import { useComputed, useSignal } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { ShieldCheck } from "lucide-preact";
import { useServices } from "../services.ts";

const KEY = "senlo.security-nudge-dismissed.";

function dismissed(userId: string) {
  try {
    return localStorage.getItem(KEY + userId) === "1";
  } catch {
    return false;
  }
}

/** A calm, dismissible suggestion to add a passkey or authenticator; never a gate (ADR 0171). */
export function SecurityNudge() {
  const { session } = useServices();
  const hidden = useSignal<string | null>(null);
  const visible = useComputed(() => {
    const user = session.user.value,
      state = session.protection.value?.state,
      closed = hidden.value;
    return Boolean(
      user?.emailVerified && state === "unenrolled" && closed !== user.id && !dismissed(user.id),
    );
  });
  function dismiss() {
    const id = session.user.peek()?.id;
    if (!id) return;
    try {
      localStorage.setItem(KEY + id, "1");
    } catch {
      // Without storage the suggestion returns next visit; this one still closes.
    }
    hidden.value = id;
  }
  // Keys survive a password reset and a sign-out everywhere, so afterwards the
  // person is asked to look at them (ADR 0234). Not dismissible: confirming is.
  const review = useComputed(() =>
    Boolean(session.user.value && session.protection.value?.passkeyReview),
  );
  if (review.value)
    return (
      <div class="mail-notice" role="status">
        <ShieldCheck size={17} />
        <span>Your password or sessions changed. Check that your passkeys are still yours.</span>
        <a class="quiet-button" href="/account-security">
          Review
        </a>
      </div>
    );
  return (
    <Show when={visible}>
      <div class="mail-notice" role="status">
        <ShieldCheck size={17} />
        <span>Add a passkey or authenticator app so a password alone can't open your mail.</span>
        <a class="quiet-button" href="/account-security">
          Set up
        </a>
        <button class="quiet-button" onClick={dismiss}>
          Not now
        </button>
      </div>
    </Show>
  );
}
