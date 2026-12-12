// Account creation paths that skip the friends code, and pre-registration takeover
// (ADR 0195); a stopped workspace keeps its address (ADR 0154).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp, mergeCookies } from "../support/app.ts";
import { HOSTED_TURNSTILE, stubSiteverify, TURNSTILE_TOKEN } from "../support/turnstile.ts";
import { initializeAccountSecurityEnvironment } from "../../src/worker/account-security.ts";
import { SIGNUP_PROOF_COOKIE } from "../../src/worker/signup-proof.ts";

const CODE = "Fixture-Friends-Code";
const VICTIM = "victim@example.test";
const ATTACKER_PASSWORD = "attacker-chosen-password";
const VICTIM_PASSWORD = "victim-chosen-password";
const publicConfig = {
  PUBLIC_SIGNUP_ENABLED: "true",
  PUBLIC_MAIL_DOMAIN: "senlo.test",
  MAIL_DOMAIN: "example.org",
  WORKSPACE_OWNER_EMAIL: "owner@example.org",
  TERMS_VERSION: "2026-10-29",
  SIGNUP_INVITE_CODE: CODE,
};
type App = Awaited<ReturnType<typeof createTestApp>>;

/** Production-like public signup: verification required, Turnstile on. */
async function hosted(context: { after(fn: () => unknown): void }) {
  stubSiteverify(context);
  const t = await createTestApp({ ...publicConfig, ...HOSTED_TURNSTILE, APP_ENV: "staging" });
  context.after(t.dispose);
  await initializeAccountSecurityEnvironment(t.env.DB, t.env.AUTH_SECURITY_GENERATION!);
  return t;
}

function signUp(t: App, email: string, password: string, extra: Record<string, unknown> = {}) {
  return t.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: TURNSTILE_TOKEN,
    body: JSON.stringify({
      name: "Friend",
      email,
      password,
      termsVersion: publicConfig.TERMS_VERSION,
      inviteCode: CODE,
      callbackURL: "/app?verified=1",
      ...extra,
    }),
  });
}
function signIn(t: App, email: string, password: string) {
  return t.request("/api/auth/sign-in/email", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
}
/** Opens the newest verification link to `to`, as a browser holding `cookie`. */
async function follow(t: App, to: string, cookie = "") {
  const message = t.outbox.findLast((m) => m.to === to && m.template === "verify-email");
  assert.ok(message, `a verification mail to ${to}`);
  const link = new URL(message.text.match(/https?:\/\/\S+/)![0]);
  return t.request(`${link.pathname}${link.search}`, { redirect: "manual", cookie });
}
const cookieNames = (response: Response) =>
  response.headers.getSetCookie().map((value) => value.split("=")[0]);
const hasSession = (response: Response) =>
  cookieNames(response).some((name) => name?.includes("session_token"));
async function account(t: App, email: string) {
  return t.env.DB.prepare(
    "SELECT u.id,u.name,u.email_verified AS verified,(SELECT address FROM public_address_reservation WHERE user_id=u.id) AS reserved FROM user u WHERE u.email=?",
  )
    .bind(email)
    .first<{ id: string; name: string; verified: number; reserved: string | null }>();
}

test("a signup for a verified address changes nothing and mails nothing", async (context) => {
  const t = await hosted(context);
  const first = await signUp(t, VICTIM, VICTIM_PASSWORD, { localPart: "victim" });
  assert.ok(hasSession(await follow(t, VICTIM, mergeCookies("", first))));
  const sent = t.outbox.length;
  const again = await signUp(t, VICTIM, ATTACKER_PASSWORD, { localPart: "other" });
  assert.equal(again.status, 200);
  assert.deepEqual(cookieNames(again), [SIGNUP_PROOF_COOKIE]);
  assert.equal(t.outbox.length, sent);
  assert.equal((await account(t, VICTIM))?.reserved, "victim@senlo.test");
  assert.equal((await signIn(t, VICTIM, ATTACKER_PASSWORD)).status, 401);
  assert.equal((await signIn(t, VICTIM, VICTIM_PASSWORD)).status, 200);
});

test("only the verified installation owner registers SSO providers", async (context) => {
  const t = await hosted(context);
  const register = (cookie: string) =>
    t.request("/api/auth/sso/register", {
      method: "POST",
      cookie,
      body: JSON.stringify({
        providerId: crypto.randomUUID(),
        issuer: "https://idp.example.test",
        domain: "corp.example.test",
        oidcConfig: {
          clientId: "client",
          clientSecret: "secret",
          authorizationEndpoint: "https://idp.example.test/authorize",
          tokenEndpoint: "https://idp.example.test/token",
          jwksEndpoint: "https://idp.example.test/jwks",
          userInfoEndpoint: "https://idp.example.test/userinfo",
        },
      }),
    });
  const session = async (email: string, extra: Record<string, unknown> = {}) => {
    const created = await signUp(t, email, VICTIM_PASSWORD, extra);
    assert.equal(created.status, 200, await created.clone().text());
    return mergeCookies("", await follow(t, email, mergeCookies("", created)));
  };
  const refused = await register(await session("friend@example.test"));
  assert.equal(refused.status, 403, await refused.clone().text());
  assert.match(await refused.text(), /registration is disabled/);
  // The owner passes the limit (the fixture IdP is not a trusted origin, so it stops later).
  const owner = await register(await session("owner@example.org", { inviteCode: undefined }));
  assert.doesNotMatch(await owner.text(), /registration is disabled/);
  assert.equal(await t.env.DB.prepare("SELECT 1 FROM sso_provider").first(), null);
});

test("SSO creates no account without the friends code while public signup is open", async (context) => {
  const t = await hosted(context);
  t.env.SSO_TRUSTED_ORIGINS = "https://idp.example.test";
  assert.equal((await signUp(t, "friend@example.test", VICTIM_PASSWORD)).status, 200);
  const { id: ownerId } = (await account(t, "friend@example.test"))!;
  // A verified provider (one registered before this rule, or by any account).
  await t.env.DB.prepare(
    "INSERT INTO sso_provider(id,issuer,oidc_config,user_id,provider_id,domain,domain_verified) VALUES(?,?,?,?,?,?,1)",
  )
    .bind(
      crypto.randomUUID(),
      "https://idp.example.test",
      JSON.stringify({
        clientId: "client",
        clientSecret: "secret",
        pkce: false,
        discoveryEndpoint: "https://idp.example.test/.well-known/openid-configuration",
        authorizationEndpoint: "https://idp.example.test/authorize",
        tokenEndpoint: "https://idp.example.test/token",
        jwksEndpoint: "https://idp.example.test/jwks",
        userInfoEndpoint: "https://idp.example.test/userinfo",
      }),
      ownerId,
      "corp",
      "corp.example.test",
    )
    .run();
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://idp.example.test/token")
      return Response.json({ access_token: "idp-access", token_type: "Bearer", expires_in: 300 });
    if (url === "https://idp.example.test/userinfo")
      return Response.json({ sub: "stranger-1", email: "stranger@corp.example.test", name: "S" });
    return original(input, init);
  }) as typeof fetch;
  context.after(() => {
    globalThis.fetch = original;
  });
  const started = await t.request("/api/auth/sign-in/sso", {
    method: "POST",
    body: JSON.stringify({ providerId: "corp", callbackURL: "/app" }),
  });
  assert.equal(started.status, 200, await started.clone().text());
  const { url } = (await started.json()) as { url: string };
  const state = new URL(url).searchParams.get("state");
  assert.ok(state);
  const callback = await t.request(`/api/auth/sso/callback/corp?code=idp-code&state=${state}`, {
    redirect: "manual",
    cookie: mergeCookies("", started),
  });
  assert.ok(callback.status >= 300, `${callback.status} ${await callback.clone().text()}`);
  assert.equal(hasSession(callback), false);
  assert.equal(await account(t, "stranger@corp.example.test"), null);
});
