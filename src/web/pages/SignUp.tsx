import { authFlowLink, oauthQuery, openLoginNavigation } from "../lib/oauth.ts";
import { computed, useComputed, useModel } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import { useEffect, useMemo } from "preact/hooks";
import { useLocation } from "preact-iso";
import { RegistrationModel } from "../../core/models/onboarding.ts";
import { webSignUpInput } from "../../core/contracts/session.ts";
import { publicSignUpFields } from "../../core/contracts/onboarding.ts";
import { createHumanCheck, withHumanCheck } from "../../core/models/human-check.ts";
import { HumanCheckWidget } from "../components/HumanCheckWidget.tsx";
import { createForm } from "../../core/models/form.ts";
import { LoginFlowModel } from "../../core/models/login-flow.ts";
import { AuthForm } from "../components/AuthForm.tsx";
import { ConnectionRecovery } from "../components/ConnectionRecovery.tsx";
import { Alert } from "../components/Alert.tsx";
import { TextField } from "../components/TextField.tsx";
import { safeNext } from "../lib/navigation.ts";
import { useServices } from "../services.ts";
import { TermsLinks } from "../components/TermsAcceptance.tsx";
import { legalIdentity } from "./legal/LegalPage.tsx";
import { surfaces } from "../lib/surfaces.ts";
import { usePageTitle } from "../lib/head.ts";

/** Hidden with invitations: a stale link then signs up like anyone else. */
function invitationFrom(next: string) {
  if (!surfaces.invitations) return undefined;
  const id = /^\/accept-invitation\/([^/?#]+)$/.exec(next)?.[1];
  try {
    return id ? decodeURIComponent(id) : undefined;
  } catch {
    return undefined;
  }
}

/** An address invitation (ADR 0190) also stands in for the friends code, while shown. */
function addressGrantFrom(next: string) {
  if (!surfaces.people) return undefined;
  const id = /^\/accept-address\/([^/?#]+)$/.exec(next)?.[1];
  try {
    return id ? decodeURIComponent(id) : undefined;
  } catch {
    return undefined;
  }
}

export function SignUp() {
  usePageTitle("Create your account");
  const { api, session } = useServices(),
    { route, query } = useLocation();
  const registration = useModel(() => new RegistrationModel(api));
  const check = useMemo(
    () => createHumanCheck(computed(() => registration.info.value?.turnstileSiteKey)),
    [registration],
  );
  const next = safeNext(query.next),
    model = useModel(() => new LoginFlowModel(api, session));
  // An invitation link stands in for the friends code; the workspace already has addresses.
  const invitationId = invitationFrom(next),
    addressGrantId = addressGrantFrom(next);
  const publicSignup = useComputed(
    () => Boolean(registration.info.value?.publicSignup) && !invitationId && !addressGrantId,
  );
  useEffect(() => {
    model.request.value = { oauthQuery: oauthQuery(), next };
  }, [model, query, next]);
  const navigate = () => openLoginNavigation(model, route);
  // The direct owner link only shows the ordinary form. It grants no admission,
  // carries no owner identity and never changes the public registration policy.
  // Until the server says which, nothing shows, so the form never flashes; an invitation
  // link still reaches its form when that surface is shown.
  const info = registration.info.value,
    invited = Boolean(invitationId || addressGrantId),
    ownerSetup =
      import.meta.env.VITE_OWNER_SETUP === "1" &&
      query.owner === "1" &&
      !invited &&
      !info?.publicSignup,
    closed = Boolean(info && !info.signupOpen && !invited && !ownerSetup);
  const requireTerms = !ownerSetup || Boolean(legalIdentity.effectiveDate);
  useEffect(() => {
    if (closed) route(authFlowLink("/sign-in", next), true);
  }, [closed, route, next]);
  if (closed || (!info && !invited && !registration.failed.value)) return null;
  return (
    <Show
      when={model.hasConnection}
      fallback={
        <>
          <Show
            when={session.notice}
            fallback={
              <AuthForm
                title={ownerSetup ? "Set up your mailbox" : "Create your account"}
                submitLabel="Create account"
                form={() => {
                  session.clearError();
                  // Strangers add the friends code and their address name (ADR 0172).
                  const schema = webSignUpInput(requireTerms).superRefine((value, issues) => {
                    if (!publicSignup.value) return;
                    const extra = publicSignUpFields.safeParse(value);
                    if (!extra.success)
                      for (const issue of extra.error.issues)
                        issues.addIssue({
                          code: "custom",
                          path: issue.path,
                          message: issue.message,
                        });
                  });
                  return createForm(
                    schema,
                    {
                      name: "",
                      email: "",
                      password: "",
                      inviteCode: "",
                      localPart: "",
                      acceptTerms: false,
                    },
                    async ({ acceptTerms: _accepted, inviteCode, localPart, ...value }) => {
                      // The server records the version these pages show (ADR 0153).
                      const termsVersion = legalIdentity.effectiveDate || undefined;
                      const extra = publicSignup.peek()
                        ? publicSignUpFields.parse({ inviteCode, localPart })
                        : invitationId
                          ? { invitationId }
                          : addressGrantId
                            ? { addressGrantId }
                            : {};
                      const ok = await model.authenticate(
                        async (request) =>
                          session.signUp(
                            { ...value, ...extra, termsVersion },
                            await withHumanCheck(check, request),
                          ),
                        "created",
                      );
                      navigate();
                      return ok;
                    },
                  );
                }}
                footer={
                  <>
                    Already have an account?{" "}
                    <a href={authFlowLink("/sign-in", next)} class="text-accent underline">
                      Sign in
                    </a>
                  </>
                }
              >
                {(form) => (
                  <>
                    <TextField
                      label="Name"
                      autoComplete="name"
                      value={form.fields.name}
                      error={form.errors.value.name}
                    />
                    <TextField
                      label={publicSignup.value ? "Recovery email" : "Email"}
                      type="email"
                      // Invited people sign in with this email; strangers with their address.
                      autoComplete={publicSignup.value ? "email" : "username"}
                      value={form.fields.email}
                      error={form.errors.value.email}
                      help={
                        publicSignup.value
                          ? "An email you already have, for sign-in links and recovery."
                          : invitationId || addressGrantId
                            ? "Use the email the invitation was sent to."
                            : ownerSetup
                              ? "Use the owner address you configured during setup."
                              : undefined
                      }
                    />
                    {publicSignup.value ? (
                      // Password managers save the full address as the login (ADR 0177).
                      <input
                        type="email"
                        autoComplete="username"
                        value={`${form.fields.localPart.value.trim().toLowerCase()}@${registration.info.value?.domain ?? ""}`}
                        readOnly
                        hidden
                        tabIndex={-1}
                        aria-hidden="true"
                        data-login-address
                      />
                    ) : null}
                    <TextField
                      label="Password"
                      type="password"
                      autoComplete="new-password"
                      value={form.fields.password}
                      error={form.errors.value.password}
                    />
                    {publicSignup.value ? (
                      <>
                        <TextField
                          label="Friends code"
                          autoComplete="off"
                          value={form.fields.inviteCode}
                          error={form.errors.value.inviteCode}
                        />
                        <TextField
                          label="Your address"
                          autoComplete="off"
                          placeholder="name"
                          suffix={`@${registration.info.value?.domain ?? ""}`}
                          value={form.fields.localPart}
                          error={form.errors.value.localPart}
                          help="This address is yours for good."
                        />
                      </>
                    ) : null}
                    {requireTerms ? (
                      <>
                        <label class="checkbox-label text-sm">
                          <input
                            type="checkbox"
                            checked={form.fields.acceptTerms}
                            aria-invalid={form.errors.value.acceptTerms ? true : undefined}
                            aria-describedby={
                              form.errors.value.acceptTerms ? "accept-terms-error" : undefined
                            }
                            onChange={(event) => {
                              form.fields.acceptTerms.value = event.currentTarget.checked;
                            }}
                          />
                          <span>
                            I agree to the <TermsLinks />
                          </span>
                        </label>
                        {form.errors.value.acceptTerms ? (
                          <p id="accept-terms-error" class="text-sm text-danger">
                            {form.errors.value.acceptTerms}
                          </p>
                        ) : null}
                      </>
                    ) : null}
                    <HumanCheckWidget check={check} action="sign-up" />
                  </>
                )}
              </AuthForm>
            }
          >
            {(message) => (
              <div class="mx-auto max-w-sm space-y-4">
                <p role="status">{message}</p>
                <a href={authFlowLink("/sign-in", next)} class="text-accent underline">
                  Sign in
                </a>
                <a
                  href={authFlowLink("/verify-email", next)}
                  class="flex min-h-11 items-center text-accent underline"
                >
                  Resend verification email
                </a>
              </div>
            )}
          </Show>
          <Show when={model.error}>
            {(message) => (
              <div class="mx-auto mt-4 max-w-sm">
                <Alert>{message}</Alert>
              </div>
            )}
          </Show>
        </>
      }
    >
      <ConnectionRecovery model={model} onNavigate={navigate} />
    </Show>
  );
}
