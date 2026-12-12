import assert from "node:assert/strict";
import { test } from "node:test";
import { decryptOAuthToken, setTokenUtil } from "better-auth/oauth2";
import { createTestApp } from "../support/app.ts";
import { createAuth } from "../../src/worker/auth.ts";
import { createDb } from "../../src/worker/db/client.ts";

test("SSO provider tokens are encrypted at rest and id tokens are not kept", async (context) => {
  const t = await createTestApp();
  context.after(t.dispose);
  await t.signUp("sso-tokens@example.test");
  const user = (await t.env.DB.prepare("SELECT id FROM user WHERE email=?")
    .bind("sso-tokens@example.test")
    .first<{ id: string }>())!;
  const auth = createAuth(createDb(t.env.DB), {
    appName: "senlo",
    baseURL: "https://app.test",
    secret: t.env.BETTER_AUTH_SECRET,
  });
  const ctx = await auth.$context,
    tokenContext = ctx as unknown as Parameters<typeof setTokenUtil>[1];
  // Better Auth's SSO callback stores tokens through this exact helper.
  const access = await setTokenUtil("provider-access-token", tokenContext),
    refresh = await setTokenUtil("provider-refresh-token", tokenContext);
  assert.notEqual(access, "provider-access-token");
  assert.equal(await decryptOAuthToken(access!, tokenContext), "provider-access-token");
  const created = await ctx.internalAdapter.createAccount({
    userId: user.id,
    providerId: "sso-example",
    accountId: "external-subject",
    accessToken: access,
    refreshToken: refresh,
    idToken: "header.provider-id-token.signature",
  });
  await ctx.internalAdapter.updateAccount(created.id, {
    idToken: "header.refreshed-id-token.signature",
  });
  const row = (await t.env.DB.prepare(
    "SELECT access_token,refresh_token,id_token FROM account WHERE provider_id='sso-example'",
  ).first<Record<string, string | null>>())!;
  assert.equal(row.id_token, null);
  assert.ok(!JSON.stringify(row).includes("provider-"));
  // Credential accounts carry no provider tokens and are unaffected.
  const credential = await t.env.DB.prepare(
    "SELECT access_token,refresh_token,id_token,password FROM account WHERE provider_id='credential' AND user_id=?",
  )
    .bind(user.id)
    .first<Record<string, string | null>>();
  assert.equal(credential?.access_token, null);
  assert.equal(credential?.id_token, null);
  assert.ok(credential?.password);
});
