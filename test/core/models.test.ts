import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ApiError } from "../../src/core/api/client.ts";
import type { AuthPort } from "../../src/core/auth/port.ts";
import { signInInput } from "../../src/core/contracts/session.ts";
import { createForm } from "../../src/core/models/form.ts";
import { SessionModel } from "../../src/core/models/session.ts";

// These run in plain Node with no DOM: the same models back the web app and
// any future React Native app, which only supply an ApiClient / AuthPort.

describe("SessionModel", () => {
  const ada = { id: "u1", name: "Ada", email: "ada@example.com", emailVerified: true };

  function fakeAuth(overrides: Partial<AuthPort> = {}): AuthPort {
    return {
      getSession: async () => null,
      signIn: async () => ada,
      signUp: async () => ada,
      signOut: async () => {},
      requestPasswordReset: async () => {},
      resetPassword: async () => {},
      sendVerificationEmail: async () => {},
      ...overrides,
    };
  }

  test("moves from unknown to signed-out to signed-in and back", async () => {
    const session = new SessionModel(fakeAuth());
    assert.equal(session.status.value, "unknown");
    await session.refresh();
    assert.equal(session.status.value, "signed-out");
    assert.equal(await session.signIn({ email: ada.email, password: "pw" }), true);
    assert.equal(session.isSignedIn.value, true);
    assert.equal(session.user.value?.name, "Ada");
    await session.signOut();
    assert.equal(session.user.value, null);
  });

  test("a failed session check is reported as unavailable and can be retried", async () => {
    let online = false;
    const session = new SessionModel(
      fakeAuth({
        getSession: async () => {
          if (!online) throw new ApiError(0, "network_error", "Could not reach the server.");
          return ada;
        },
      }),
    );
    await session.refresh();
    assert.equal(session.status.value, "unavailable");
    assert.equal(session.error.value, "Could not reach the server.");
    online = true;
    await session.refresh();
    assert.equal(session.status.value, "signed-in");
  });

  test("expire() drops a session the server rejected", async () => {
    const session = new SessionModel(fakeAuth({ getSession: async () => ada }));
    await session.refresh();
    session.expire();
    assert.equal(session.status.value, "signed-out");
    assert.equal(session.user.value, null);
  });

  test("surfaces auth errors without changing the session", async () => {
    const session = new SessionModel(
      fakeAuth({
        signIn: async () => {
          throw new ApiError(401, "invalid_email_or_password", "Invalid email or password");
        },
      }),
    );
    await session.refresh();
    assert.equal(await session.signIn({ email: "x@example.com", password: "nope" }), false);
    assert.equal(session.error.value, "Invalid email or password");
    assert.equal(session.status.value, "signed-out");
    assert.equal(session.pending.value, false);
  });
});

describe("createForm", () => {
  test("reports the first issue per field after a submit attempt", async () => {
    const submitted: unknown[] = [];
    const form = createForm(signInInput, { email: "", password: "" }, async (value) => {
      submitted.push(value);
      return true;
    });
    assert.equal(await form.submit(), false);
    assert.equal(form.errors.value.email, "Enter a valid email address.");
    form.fields.email.value = "ada@example.com";
    form.fields.password.value = "secret";
    assert.deepEqual(form.errors.value, {});
    assert.equal(await form.submit(), true);
    assert.deepEqual(submitted, [{ email: "ada@example.com", password: "secret" }]);
  });
});

describe("OrganizationsModel", () => {
  test("falls back to a remaining organization when the active one is gone", async () => {
    const { signal } = await import("@preact/signals-core");
    const { OrganizationsModel } = await import("../../src/core/models/organizations.ts");
    const own = { id: "own", name: "Own", slug: "own" };
    let active: string | null = "removed";
    const calls: string[] = [];
    const port = {
      list: async () => [own],
      active: async () => {
        if (active !== "own") throw new ApiError(403, "forbidden", "Not a member.");
        return {
          ...own,
          members: [
            { id: "m", userId: "u1", role: "owner", user: { name: "U", email: "u@x.test" } },
          ],
          invitations: [],
        };
      },
      setActive: async (id: string) => {
        calls.push(`setActive:${id}`);
        active = id;
      },
    } as unknown as import("../../src/core/auth/organization-port.ts").OrganizationPort;
    const model = new OrganizationsModel(port, signal<string | undefined>("u1"));
    await model.load();
    assert.deepEqual(calls, ["setActive:own"]);
    assert.equal(model.activeId.value, "own");
    assert.equal(model.isOwner.value, true);
    assert.equal(model.status.value, "ready");
    model[Symbol.dispose]();
  });
});
