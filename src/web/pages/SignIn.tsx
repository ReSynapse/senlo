import { authFlowLink, oauthQuery, openLoginNavigation } from "../lib/oauth.ts";
import { useModel, useSignal } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { useEffect } from "preact/hooks";
import { useLocation } from "preact-iso";
import { signInInput } from "../../core/contracts/session.ts";
import { createForm } from "../../core/models/form.ts";
import { LoginFlowModel } from "../../core/models/login-flow.ts";
import { RegistrationModel } from "../../core/models/onboarding.ts";
import { passkeySignIn } from "../../core/auth/passkey-port.ts";
import { AuthForm } from "../components/AuthForm.tsx";
import { ConnectionRecovery } from "../components/ConnectionRecovery.tsx";
import { Alert } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { TextField } from "../components/TextField.tsx";
import { safeNext } from "../lib/navigation.ts";
import { surfaces } from "../lib/surfaces.ts";
import { useServices } from "../services.ts";
import { usePageTitle } from "../lib/head.ts";

export function SignIn() {
  usePageTitle("Sign in");
  const { api, session, sso, passkeys } = useServices(),
    { route, query } = useLocation();
  const next = safeNext(query.next),
    model = useModel(() => new LoginFlowModel(api, session, sso)),
    // A single-owner installation has no sign-up to offer (ADR 0254).
    registration = useModel(() => new RegistrationModel(api));
  useEffect(() => {
    model.request.value = { oauthQuery: oauthQuery(), next };
  }, [model, query, next]);
  const navigate = () => openLoginNavigation(model, route);
  const passkeyBusy = useSignal(false);
  return (
    <Show
      when={model.hasConnection}
      fallback={
        <>
          <AuthForm
            title="Sign in"
            submitLabel="Sign in"
            disabled={model.busy.value}
            form={() => {
              session.clearError();
              return createForm(signInInput, { email: "", password: "" }, async (value) => {
                const ok = await model.authenticate(
                  (request) => session.signIn(value, request),
                  "selected",
                );
                navigate();
                return ok;
              });
            }}
            footer={
              <>
                {registration.info.value?.signupOpen ? (
                  <>
                    New here?{" "}
                    <a href={authFlowLink("/sign-up", next)} class="text-accent underline">
                      Create an account
                    </a>
                  </>
                ) : null}
                {/* Rarely needed by the owner, so it rests as one quiet line. */}
                <span class="block">
                  <a
                    href={authFlowLink("/verify-email", next)}
                    class="inline-flex min-h-11 items-center text-muted underline"
                  >
                    Resend verification email
                  </a>
                </span>
              </>
            }
          >
            {(form) => (
              <>
                <TextField
                  label="Email"
                  type="email"
                  autoComplete="username"
                  value={form.fields.email}
                  error={form.errors.value.email}
                />
                <TextField
                  label="Password"
                  type="password"
                  autoComplete="current-password"
                  value={form.fields.password}
                  error={form.errors.value.password}
                />
                <a href="/forgot-password" class="-mt-2 self-end text-sm text-muted underline">
                  Forgot your password?
                </a>
              </>
            )}
          </AuthForm>
          <Show when={model.error}>
            {(message) => (
              <div class="mx-auto mt-4 max-w-sm">
                <Alert>{message}</Alert>
              </div>
            )}
          </Show>
          {/* A passkey names no account: the browser offers the ones it holds. */}
          {passkeys.available() ? (
            <div class="mx-auto mt-4 flex max-w-sm justify-center">
              <Button
                variant="secondary"
                busy={passkeyBusy.value}
                disabled={model.busy.value || session.pending.value}
                onClick={() => {
                  session.clearError();
                  passkeyBusy.value = true;
                  void model
                    .authenticate(
                      (request) =>
                        session.establish(
                          (signal) => passkeySignIn(api, passkeys, signal),
                          request,
                        ),
                      "selected",
                    )
                    .finally(() => {
                      passkeyBusy.value = false;
                    })
                    .then(navigate);
                }}
              >
                Sign in with a passkey
              </Button>
            </div>
          ) : null}
          {/* Single sign-on is a second path; it waits behind one quiet line. */}
          {surfaces.singleSignOn && (
            <details
              class="sso-option mx-auto mt-6 mb-16 max-w-sm px-4"
              open={Boolean(
                model.ssoBusy.value || model.ssoError.value || model.ssoForm.error.value,
              )}
            >
              <summary>Use single sign-on instead</summary>
              <form
                class="mt-4 flex flex-col gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void model.ssoForm.submit().then(navigate);
                }}
                noValidate
              >
                <TextField
                  label="Work email for single sign-on"
                  type="email"
                  autoComplete="email"
                  value={model.ssoForm.fields.email}
                  error={model.ssoForm.errors.value.email}
                />
                <Button
                  type="submit"
                  variant="secondary"
                  busy={model.ssoBusy.value}
                  disabled={model.busy.value || session.pending.value}
                >
                  Continue with SSO
                </Button>
                <Show when={model.ssoError}>{(message) => <Alert>{message}</Alert>}</Show>
                <Show when={model.ssoForm.error}>{(message) => <Alert>{message}</Alert>}</Show>
              </form>
            </details>
          )}
        </>
      }
    >
      <ConnectionRecovery model={model} onNavigate={navigate} />
    </Show>
  );
}
