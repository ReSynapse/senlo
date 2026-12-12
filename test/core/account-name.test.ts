import assert from "node:assert/strict";
import { test } from "node:test";
import { createApiClient } from "../../src/core/api/client.ts";
import type { AuthPort } from "../../src/core/auth/port.ts";
import type { AccountSecurityStatus } from "../../src/core/contracts/account-security.ts";
import { AccountNameModel } from "../../src/core/models/account-name.ts";
import { SessionModel } from "../../src/core/models/session.ts";

const user = { id: "owner", name: "Owner", email: "owner@example.test", emailVerified: true };
const assured: AccountSecurityStatus = {
  state: "assured",
  mandatory: false,
  operatorRecoveryRequired: false,
  enrolled: false,
  emailVerified: true,
  primaryReady: true,
  repairReady: false,
  passwordAvailable: true,
  pendingEnrollment: false,
  recentUntil: null,
};
const json = (value: unknown, code = 200) => new Response(JSON.stringify(value), { status: code });

async function fixture(reply: () => Response) {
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
  const session = new SessionModel(auth, async () => assured);
  const api = createApiClient({
    baseUrl: "https://mail.example.test",
    fetch: async (input, init) => {
      calls.push({
        path: new URL(String(input)).pathname,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return reply();
    },
  });
  await session.refresh();
  return { session, model: new AccountNameModel(api, session), calls };
}

test("saving a name sends only the trimmed name and updates the signed-in user", async () => {
  const { session, model, calls } = await fixture(() => json({ status: true }));
  assert.equal(model.name.value, "Owner");
  assert.equal(model.changed.value, false);
  model.name.value = "  New Owner ";
  assert.equal(model.changed.value, true);
  assert.equal(await model.save(), true);
  assert.deepEqual(calls, [{ path: "/api/auth/update-user", body: { name: "New Owner" } }]);
  assert.equal(session.user.value?.name, "New Owner");
  assert.equal(session.primaryUser.value?.name, "New Owner");
  assert.equal(model.name.value, "New Owner");
  assert.equal(model.saved.value, true);
  assert.equal(model.changed.value, false);
  model[Symbol.dispose]();
  session[Symbol.dispose]();
});

test("an empty or too long name is refused locally; a server refusal keeps the old name", async () => {
  const { session, model, calls } = await fixture(() =>
    json({ error: { code: "invalid", message: "Enter a name of up to 100 characters." } }, 422),
  );
  model.name.value = "   ";
  assert.equal(await model.save(), false);
  assert.equal(model.error.value, "Enter your name.");
  model.name.value = "x".repeat(101);
  assert.equal(await model.save(), false);
  assert.equal(calls.length, 0);
  model.name.value = "Refused";
  assert.equal(await model.save(), false);
  assert.equal(model.error.value, "Enter a name of up to 100 characters.");
  assert.equal(session.user.value?.name, "Owner");
  model[Symbol.dispose]();
  session[Symbol.dispose]();
});
