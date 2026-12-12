import assert from "node:assert/strict";
import { test } from "node:test";
import { ssoRequest } from "../../src/worker/auth.ts";
import { createTestApp } from "../support/app.ts";

test("only SSO endpoints and OAuth callbacks load the SSO plugin", () => {
  for (const path of [
    "/api/auth/sign-in/sso",
    "/api/auth/sso/register",
    "/api/auth/sso/providers",
    "/api/auth/sso/callback/acme",
    "/api/auth/sso/saml2/sp/acs/acme",
    "/api/auth/sso/saml2/sp/metadata",
    "/api/auth/callback/acme",
  ])
    assert.equal(ssoRequest(path), true, path);
  for (const path of [
    "/api/auth/get-session",
    "/api/auth/sign-in/email",
    "/api/auth/organization/list",
    "/api/auth/sign-in/ssox",
    "/api/mail",
  ])
    assert.equal(ssoRequest(path), false, path);
});

test("SSO endpoints still answer, behind the same session and protection checks", async () => {
  const t = await createTestApp();
  try {
    assert.equal((await t.request("/api/auth/sso/providers")).status, 401);
    const { cookie } = await t.signUp("sso-split@example.test");
    const listed = await t.request("/api/auth/sso/providers", { cookie });
    assert.equal(listed.status, 200, await listed.clone().text());
    assert.deepEqual(await listed.json(), { providers: [] });
    // A non-SSO request on the same app does not serve SSO routes.
    assert.equal((await t.request("/api/auth/get-session", { cookie })).status, 200);
  } finally {
    await t.dispose();
  }
});
