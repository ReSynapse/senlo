import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { ApiError, createApiClient } from "../../src/core/api/client.ts";
import {
  betterAuthPort,
  type AuthPort,
  type BetterAuthClientLike,
} from "../../src/core/auth/port.ts";
import { nativeAuthCallback } from "../../src/core/auth/native-callback.ts";
import { AgentsModel } from "../../src/core/models/agents.ts";
import { listGrants } from "../../src/core/contracts/agents.ts";
import {
  PasswordRequestModel,
  PasswordResetModel,
  type PasswordResetLink,
} from "../../src/core/models/password-recovery.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => (resolve = yes));
  return { promise, resolve };
}
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
function auth(overrides: Partial<AuthPort> = {}): AuthPort {
  return {
    getSession: async () => null,
    signOut: async () => {},
    signIn: async () => {
      throw new Error("Unexpected sign-in");
    },
    signUp: async () => {
      throw new Error("Unexpected sign-up");
    },
    requestPasswordReset: async () => {},
    resetPassword: async () => {},
    sendVerificationEmail: async () => {},
    ...overrides,
  };
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("recovery validates addresses and disposal rejects a late completion with cancellation", async () => {
  const pending = deferred<void>();
  let calls = 0,
    requestSignal: AbortSignal | undefined;
  const model = new PasswordRequestModel(
    auth({
      requestPasswordReset: async (email, callback, request) => {
        assert.equal(email, "unknown@example.test");
        assert.equal(callback, "senlo://reset-password");
        requestSignal = request?.signal;
        calls++;
        await pending.promise;
      },
    }),
    "senlo://reset-password",
  );
  model.form.fields.email.value = "invalid";
  assert.equal(await model.form.submit(), false);
  assert.equal(calls, 0);
  model.form.fields.email.value = "unknown@example.test";
  const submitted = model.form.submit();
  model[Symbol.dispose]();
  pending.resolve();
  assert.equal(await submitted, false);
  assert.equal(requestSignal?.aborted, true);
  assert.equal(model.sentTo.peek(), null);
  assert.equal(model.error.peek(), null);
  assert.equal(model.form.fields.email.peek(), "");
});

test("unknown-account recovery has the same visible success and failed requests remain retryable", async () => {
  let online = false;
  const model = new PasswordRequestModel(
    auth({
      requestPasswordReset: async () => {
        if (!online) throw new ApiError(0, "network_error", "Could not reach the server.");
      },
    }),
    "senlo://reset-password",
  );
  try {
    model.form.fields.email.value = "unknown@example.test";
    assert.equal(await model.form.submit(), false);
    assert.equal(model.sentTo.peek(), null);
    assert.match(model.error.peek()!, /Could not reach/);
    online = true;
    assert.equal(await model.form.submit(), true);
    assert.equal(model.sentTo.peek(), "unknown@example.test");
    assert.equal(model.error.peek(), null);
  } finally {
    model[Symbol.dispose]();
  }
});

test("reset-link replacement clears credentials, cancels the old request and cannot report its success", async () => {
  const first = deferred<void>(),
    signals: AbortSignal[] = [],
    tokens: string[] = [];
  const link = signal<PasswordResetLink>({ token: null, invalid: true });
  const model = new PasswordResetModel(
    auth({
      resetPassword: async (token, _password, request) => {
        tokens.push(token);
        signals.push(request!.signal!);
        if (token === "first") await first.promise;
      },
    }),
    link,
  );
  try {
    model.form.fields.password.value = "valid-password";
    assert.equal(await model.form.submit(), false);
    assert.match(model.error.peek()!, /invalid or has expired/);
    assert.equal(tokens.length, 0);
    link.value = { token: "first", invalid: false };
    model.form.fields.password.value = "first-password";
    const old = model.form.submit();
    link.value = { token: "second", invalid: false };
    assert.equal(model.form.fields.password.peek(), "");
    assert.equal(signals[0]!.aborted, true);
    model.form.fields.password.value = "new-password";
    first.resolve();
    assert.equal(await old, false);
    assert.equal(model.done.peek(), false);
    assert.equal(model.form.fields.password.peek(), "new-password");
    assert.equal(await model.form.submit(), true);
    assert.equal(model.done.peek(), true);
    assert.equal(model.form.fields.password.peek(), "");
    assert.deepEqual(tokens, ["first", "second"]);
  } finally {
    model[Symbol.dispose]();
  }
});

test("native callback selection is limited to configured addresses and rejects ambiguous tokens", () => {
  for (const reset of ["senlo://reset-password", "exp://127.0.0.1:8082/--/reset-password"]) {
    const callbacks = { reset, verification: reset.replace("reset-password", "verified") };
    assert.deepEqual(nativeAuthCallback(reset + "?token=fixture", callbacks), {
      kind: "reset",
      link: { token: "fixture", invalid: false },
    });
    assert.equal(nativeAuthCallback(reset + "?token=one&token=two", callbacks)?.kind, "reset");
    assert.equal(
      (nativeAuthCallback(reset + "?token=one&token=two", callbacks) as { link: PasswordResetLink })
        .link.invalid,
      true,
    );
    assert.equal(
      (nativeAuthCallback(reset + "?error=INVALID_TOKEN", callbacks) as { link: PasswordResetLink })
        .link.invalid,
      true,
    );
    assert.equal(nativeAuthCallback(reset + "#token=secret", callbacks), null);
    assert.equal(
      nativeAuthCallback(reset.replace("reset-password", "other") + "?token=fixture", callbacks),
      null,
    );
    assert.equal(
      nativeAuthCallback(
        reset.replace("127.0.0.1", "attacker.example.test").replace("senlo:", "other:") +
          "?token=fixture",
        callbacks,
      ),
      null,
    );
    assert.deepEqual(nativeAuthCallback(callbacks.verification, callbacks), {
      kind: "verification",
      invalid: false,
    });
  }
});

test("agent reads and completed revocations cannot cross account changes or start post-sign-out reads", async () => {
  const account = signal<string | null>("first"),
    first = deferred<Response>(),
    mutation = deferred<Response>();
  const calls: { method: string; signal?: AbortSignal | null }[] = [];
  let reads = 0;
  const api = createApiClient({
    baseUrl: "",
    fetch: async (_url, init) => {
      calls.push({ method: init?.method || "GET", signal: init?.signal });
      if (init?.method === "DELETE") return mutation.promise;
      reads++;
      return reads === 1
        ? first.promise
        : json({ grants: [{ id: "second", clientName: "Second account", scopes: ["mail:read"] }] });
    },
  });
  const model = new AgentsModel(api, account);
  try {
    await tick();
    account.value = "second";
    await tick();
    first.resolve(
      json({ grants: [{ id: "first", clientName: "First account", scopes: ["mail:manage"] }] }),
    );
    await tick();
    assert.deepEqual(
      model.grants.peek().map((grant) => grant.id),
      ["second"],
    );
    assert.equal(calls[0]!.signal?.aborted, true);
    const revoke = model.revoke("second");
    await tick();
    account.value = null;
    const before = calls.length;
    mutation.resolve(json({ revoked: true }));
    assert.equal(await revoke, false);
    assert.equal(calls.length, before);
    assert.deepEqual(model.grants.peek(), []);
    assert.equal(model.busy.peek(), false);
    assert.equal(calls.at(-1)!.signal?.aborted, true);
  } finally {
    model[Symbol.dispose]();
  }
});

test("successful revocation removes the connection even if list refresh fails", async () => {
  const account = signal("owner");
  let revoked = false;
  const model = new AgentsModel(
    createApiClient({
      baseUrl: "",
      fetch: async (_url, init) => {
        if (init?.method === "DELETE") {
          revoked = true;
          return json({ revoked: true });
        }
        return revoked
          ? json({}, 503)
          : json({ grants: [{ id: "agent", clientName: "Assistant", scopes: ["mail:read"] }] });
      },
    }),
    account,
  );
  try {
    await tick();
    assert.equal(await model.revoke("agent"), true);
    assert.deepEqual(model.grants.peek(), []);
    assert.equal(model.status.peek(), "error");
    assert.ok(model.error.peek());
    assert.equal(model.busy.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});

test("cancellation during native cookie lookup prevents a request with the next account's credentials", async () => {
  const cookie = deferred<Record<string, string>>(),
    controller = new AbortController();
  let requests = 0,
    headers = 0;
  const api = createApiClient({
    baseUrl: "",
    headers: () => {
      headers++;
      return cookie.promise;
    },
    fetch: async () => {
      requests++;
      return json({ grants: [] });
    },
  });
  const result = api.call(listGrants, { signal: controller.signal });
  controller.abort();
  cookie.resolve({ Cookie: "next-account-fixture" });
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(requests, 0);
  await assert.rejects(api.call(listGrants, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(headers, 1, "pre-cancelled requests cannot read native storage");
});

test("the auth adapter forwards recovery cancellation and the native callback without changing them", async () => {
  const request = new AbortController();
  const client = {
    requestPasswordReset: async (input: {
      redirectTo: string;
      fetchOptions?: { signal?: AbortSignal };
    }) => {
      assert.equal(input.redirectTo, "senlo://reset-password");
      assert.equal(input.fetchOptions?.signal, request.signal);
      return { data: {}, error: null };
    },
    resetPassword: async (input: { fetchOptions?: { signal?: AbortSignal } }) => {
      assert.equal(input.fetchOptions?.signal, request.signal);
      return { data: {}, error: null };
    },
  } as unknown as BetterAuthClientLike;
  const port = betterAuthPort(client);
  await port.requestPasswordReset("unknown@example.test", "senlo://reset-password", {
    signal: request.signal,
  });
  await port.resetPassword("fixture", "valid-password", { signal: request.signal });
});
