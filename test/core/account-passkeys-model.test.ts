import assert from "node:assert/strict";
import { test } from "node:test";
import { createApiClient } from "../../src/core/api/client.ts";
import type { AuthPort } from "../../src/core/auth/port.ts";
import { passkeyCancelled, type PasskeyPort } from "../../src/core/auth/passkey-port.ts";
import type {
  AccountSecurityStatus,
  PasskeyCreationOptions,
  PasskeyRequestOptions,
} from "../../src/core/contracts/account-security.ts";
import { AccountProtectionModel } from "../../src/core/models/account-protection.ts";
import { SessionModel } from "../../src/core/models/session.ts";

const user = { id: "owner", name: "Owner", email: "owner@example.test", emailVerified: true };
const status = (
  state: AccountSecurityStatus["state"],
  extra: Partial<AccountSecurityStatus> = {},
): AccountSecurityStatus => ({
  state,
  mandatory: state !== "unenrolled",
  operatorRecoveryRequired: false,
  enrolled: state !== "unenrolled",
  emailVerified: true,
  primaryReady: true,
  repairReady: false,
  passwordAvailable: true,
  pendingEnrollment: false,
  recentUntil: null,
  ...extra,
});
const creation: PasskeyCreationOptions = {
  rp: { id: "mail.example.test", name: "senlo" },
  user: { id: "b3duZXI", name: user.email, displayName: user.name },
  challenge: "Y3JlYXRl",
  pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  timeout: 300_000,
  attestation: "none",
  authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
  excludeCredentials: [],
};
const request: PasskeyRequestOptions = {
  challenge: "Z2V0",
  rpId: "mail.example.test",
  timeout: 300_000,
  userVerification: "preferred",
  allowCredentials: [{ type: "public-key", id: "a2V5" }],
};
const challengeId = "3b241101-e2bb-4255-8caf-4136c566a962";
const passkey = {
  id: "9c5b94b1-35ad-49bb-b118-8e8fc24abf80",
  name: "Laptop",
  createdAt: new Date(0).toISOString(),
  lastUsedAt: null,
  synced: false,
  signsIn: true,
};
const assertion = { id: "a2V5", clientDataJSON: "Yw", authenticatorData: "YQ", signature: "cw" };
const json = (value: unknown, code = 200) => new Response(JSON.stringify(value), { status: code });

async function fixture(
  initial: AccountSecurityStatus,
  respond: (path: string, body: unknown) => Response,
  port?: Partial<PasskeyPort> | null,
) {
  const calls: { path: string; body: unknown }[] = [];
  const auth: AuthPort = {
    getSession: async () => user,
    signIn: async () => user,
    signUp: async () => user,
    signOut: async () => {},
    requestPasswordReset: async () => {},
    resetPassword: async () => {},
    sendVerificationEmail: async () => {},
  };
  const session = new SessionModel(auth, async () => initial);
  const api = createApiClient({
    baseUrl: "https://mail.example.test",
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname,
        body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path, body });
      return respond(path, body);
    },
  });
  const ceremonies: string[] = [];
  const passkeys: PasskeyPort | undefined =
    port === null
      ? undefined
      : {
          available: () => true,
          create: async () => {
            ceremonies.push("create");
            return { clientDataJSON: "Yw", attestationObject: "YQ" };
          },
          get: async () => {
            ceremonies.push("get");
            return assertion;
          },
          ...port,
        };
  const model = new AccountProtectionModel(api, session, undefined, undefined, passkeys);
  await session.refresh();
  return { model, session, calls, ceremonies };
}

test("a first passkey waits for saved recovery codes, then enrolls and clears them", async () => {
  const codes = Array.from({ length: 10 }, (_, i) => `RECOVERYCODE-${i}-ABCDEFGH`);
  const t = await fixture(status("unenrolled"), (path) =>
    path.endsWith("/passkeys/registration")
      ? json({ challengeId, options: creation, recoveryCodes: codes })
      : json({ passkey, status: status("assured", { authenticatorApp: false, passkeys: 1 }) }),
  );
  // The approval comes first: without the password nothing is sent or created.
  assert.equal(await t.model.startPasskey("password"), false);
  assert.equal(t.calls.length, 0);
  t.model.password.value = "the-account-password";
  assert.equal(await t.model.startPasskey("password"), true);
  assert.deepEqual(t.calls[0], {
    path: "/api/account-security/passkeys/registration",
    body: { password: "the-account-password" },
  });
  assert.equal(t.model.password.value, "", "the password leaves memory after the request");
  assert.deepEqual(t.model.passkeySetup.value?.recoveryCodes, codes);
  // Nothing is created, and no request is sent, until the codes are saved.
  assert.equal(await t.model.finishPasskey(), false);
  assert.deepEqual(t.ceremonies, []);
  assert.equal(t.calls.length, 1);
  t.model.saved.value = true;
  t.model.passkeyName.value = "  Laptop ";
  assert.equal(await t.model.finishPasskey(), true);
  assert.deepEqual(t.ceremonies, ["create"]);
  assert.deepEqual(t.calls[1], {
    path: "/api/account-security/passkeys",
    body: {
      challengeId,
      name: "Laptop",
      credential: { clientDataJSON: "Yw", attestationObject: "YQ" },
      recoverySaved: true,
    },
  });
  assert.equal(t.session.status.value, "signed-in");
  assert.equal(t.session.protection.value?.passkeys, 1);
  assert.equal(t.model.passkeySetup.value, null, "recovery codes leave memory after enrollment");
  assert.deepEqual(
    t.model.passkeys.value.map((item) => item.name),
    ["Laptop"],
  );
});

test("a dismissed prompt keeps the issued challenge and needs no security check", async () => {
  const t = await fixture(
    status("assured", { passkeys: 1 }),
    (path) =>
      path.endsWith("/passkeys/assertion")
        ? json({ challengeId, options: request })
        : json({ challengeId, options: creation }),
    {
      create: async () => {
        throw passkeyCancelled();
      },
    },
  );
  assert.equal(await t.model.startPasskey("passkey"), true);
  assert.deepEqual(
    t.calls.map((call) => [call.path, call.body]),
    [
      ["/api/account-security/passkeys/assertion", { purpose: "add-key" }],
      [
        "/api/account-security/passkeys/registration",
        { passkey: { challengeId, credential: assertion } },
      ],
    ],
  );
  assert.equal(await t.model.finishPasskey(), false);
  assert.match(t.model.error.value ?? "", /cancelled or timed out/);
  assert.equal(t.model.needsRefresh.value, false);
  assert.ok(t.model.passkeySetup.value, "the person can try the same setup again");
  assert.equal(t.calls.length, 2, "nothing was sent after the dismissed prompt");
});

test("the second step sends the key's assertion for its own challenge", async () => {
  const t = await fixture(status("challenge-required", { passkeys: 1 }), (path) =>
    path.endsWith("/passkeys/assertion")
      ? json({ challengeId, options: request })
      : json(status("assured", { passkeys: 1 })),
  );
  assert.equal(t.session.status.value, "challenge-required");
  assert.equal(await t.model.verifyFactorWithPasskey(), true);
  assert.deepEqual(t.calls, [
    { path: "/api/account-security/passkeys/assertion", body: {} },
    {
      path: "/api/account-security/verify",
      body: { passkey: { challengeId, credential: assertion } },
    },
  ]);
  assert.equal(t.session.status.value, "signed-in");
});

test("approving an action names that action in the challenge and the proof", async () => {
  const action = {
    method: "POST" as const,
    path: "/api/account-security/revoke-all",
    bodySha256: "a".repeat(64),
  };
  let stepUps = 0;
  const proofId = "0d9d2a2e-6d0b-4a55-9d0e-3a0f8a1f2b11";
  const t = await fixture(status("assured", { passkeys: 1 }), (path) => {
    if (path.endsWith("/passkeys/assertion")) return json({ challengeId, options: request });
    // The first attempt has no recent factor; the second carries the assertion.
    return ++stepUps === 1
      ? json({ error: { code: "mfa_step_up_required", message: "Confirm." } }, 403)
      : json({ proofId, expiresAt: new Date(60_000).toISOString() });
  });
  const proof = t.model.requestActionProof(action);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(t.model.pendingAction.value, action);
  assert.equal(await t.model.confirmActionWithPasskey(), true);
  assert.equal(await proof, proofId);
  assert.deepEqual(t.calls.slice(1), [
    { path: "/api/account-security/passkeys/assertion", body: { action } },
    {
      path: "/api/account-security/step-up",
      body: { ...action, passkey: { challengeId, credential: assertion } },
    },
  ]);
  assert.equal(t.model.pendingAction.value, null);
});

test("without a platform port passkey actions change nothing", async () => {
  const t = await fixture(status("assured"), () => json({}), null);
  assert.equal(t.model.passkeysAvailable.value, false);
  assert.equal(await t.model.startPasskey("code"), false);
  assert.match(t.model.error.value ?? "", /cannot use passkeys/);
  assert.equal(await t.model.verifyFactorWithPasskey(true), false);
  assert.equal(t.calls.length, 0);
});

test("a refused approval creates nothing on the device, and a refused store ends the setup", async () => {
  // The server refuses the code: the device is never asked to create a key.
  const refused = await fixture(status("assured", { passkeys: 1 }), () =>
    json({ error: { code: "security_conflict", message: "Not verified." } }, 409),
  );
  refused.model.code.value = "123456";
  assert.equal(await refused.model.startPasskey("code"), false);
  assert.deepEqual(refused.ceremonies, []);
  assert.equal(refused.model.passkeySetup.value, null);
  assert.deepEqual(refused.calls[0]?.body, { code: "123456" });

  // The device created a key but the server refused to store it: the spent
  // challenge is dropped, so a second press starts over instead of creating
  // another key the server would never hold.
  const stranded = await fixture(status("assured", { passkeys: 1 }), (path) =>
    path.endsWith("/passkeys/registration")
      ? json({ challengeId, options: creation })
      : json({ error: { code: "passkey_limit", message: "Remove one first." } }, 409),
  );
  stranded.model.code.value = "123456";
  assert.equal(await stranded.model.startPasskey("code"), true);
  assert.equal(await stranded.model.finishPasskey(), false);
  assert.deepEqual(stranded.ceremonies, ["create"]);
  assert.equal(stranded.model.passkeySetup.value, null);
  assert.equal(await stranded.model.finishPasskey(), false);
  assert.deepEqual(stranded.ceremonies, ["create"], "no second device credential");
});
