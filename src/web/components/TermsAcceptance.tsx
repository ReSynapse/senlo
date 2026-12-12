import { useModel } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { TermsAcceptanceModel } from "../../core/models/terms.ts";
import { useServices } from "../services.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { surfaces } from "../lib/surfaces.ts";

export function TermsLinks() {
  return (
    <>
      <a href="/terms" class="text-accent underline">
        Terms
      </a>{" "}
      and{" "}
      <a href="/acceptable-use" class="text-accent underline">
        Acceptable Use Policy
      </a>
      , and I have read the{" "}
      <a href="/privacy" class="text-accent underline">
        Privacy Policy
      </a>
      .
    </>
  );
}

/** Blocks private pages until the account accepts the current terms version. */
export function TermsAcceptance() {
  const { api, session } = useServices();
  const model = useModel(() => new TermsAcceptanceModel(api, session));
  return (
    <form
      class="mx-auto flex max-w-sm flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void model.accept();
      }}
    >
      <h1 class="text-xl font-semibold">Review the updated terms</h1>
      <p class="text-sm text-muted">
        The terms changed on {model.required}. Accept them to keep using your mail.
      </p>
      <label class="checkbox-label text-sm">
        <input
          type="checkbox"
          checked={model.agreed}
          disabled={model.busy}
          onChange={(event) => {
            model.agreed.value = event.currentTarget.checked;
          }}
        />
        <span>
          I agree to the <TermsLinks />
        </span>
      </label>
      <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
      <div class="flex flex-wrap gap-3">
        <Button type="submit" busy={model.busy.value}>
          Accept and continue
        </Button>
        <Button variant="secondary" onClick={() => void session.signOut()}>
          Sign out
        </Button>
      </div>
      {/* Closing the account is offered only where account self-service is shown. */}
      {surfaces.accountSelfService ? (
        <p class="text-sm text-muted">
          To close your account instead, open{" "}
          <a href="/account-security" class="text-accent underline">
            account security
          </a>
          .
        </p>
      ) : null}
    </form>
  );
}
