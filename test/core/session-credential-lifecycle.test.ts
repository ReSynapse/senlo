import assert from "node:assert/strict";
import { test } from "node:test";
import { effect } from "@preact/signals-core";
import { ApiError, createApiClient } from "../../src/core/api/client.ts";
import type { AuthPort, AuthRequestOptions } from "../../src/core/auth/port.ts";
import type { AccountSecurityStatus } from "../../src/core/contracts/account-security.ts";
import type { SessionUser } from "../../src/core/contracts/session.ts";
import { LoginFlowModel } from "../../src/core/models/login-flow.ts";
import { SessionModel } from "../../src/core/models/session.ts";

const account: SessionUser = {
  id: "synthetic-owner",
  name: "Synthetic owner",
  email: "owner@example.test",
  emailVerified: true,
};
const credentials = { email: account.email, password: "synthetic-password" };
function protection(state: AccountSecurityStatus["state"]): AccountSecurityStatus {
  return {
    state,
    mandatory: true,
    operatorRecoveryRequired: false,
    enrolled: state !== "setup-required",
    emailVerified: true,
    primaryReady: true,
    repairReady: false,
    passwordAvailable: true,
    pendingEnrollment: false,
    recentUntil: null,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => (resolve = yes));
  return { promise, resolve };
}
function port(overrides: Partial<AuthPort> = {}): AuthPort {
  return {
    getSession: async () => null,
    signIn: async () => account,
    signUp: async () => account,
    signOut: async () => {},
    requestPasswordReset: async () => {},
    resetPassword: async () => {},
    sendVerificationEmail: async () => {},
    ...overrides,
  };
}
function login(session: SessionModel) {
  let privateCalls = 0;
  const api = createApiClient({
    baseUrl: "https://mail.example.test",
    fetch: async () => {
      privateCalls++;
      return new Response("{}", { headers: { "Content-Type": "application/json" } });
    },
  });
  const flow = new LoginFlowModel(api, session);
  flow.request.value = { oauthQuery: "client_id=agent&state=signed", next: "/app" };
  let mounted = true;
  // Native SessionGate removes AuthScreen when session status leaves signed-out.
  // Its screen-owned LoginFlowModel then aborts the initiating request.
  const stopGate = effect(() => {
    if (session.status.value !== "signed-out" && mounted) {
      mounted = false;
      flow[Symbol.dispose]();
    }
  });
  return {
    flow,
    mounted: () => mounted,
    privateCalls: () => privateCalls,
    dispose() {
      stopGate();
      if (mounted) flow[Symbol.dispose]();
      session[Symbol.dispose]();
    },
  };
}

for (const operation of ["signIn", "signUp"] as const) {
  test(`native ${operation} stays mounted until server protection resolves, without private startup`, async () => {
    const authReply = deferred<SessionUser>(),
      securityReply = deferred<AccountSecurityStatus>(),
      protectionStarted = deferred<void>();
    let dispatched = 0,
      protectionReads = 0,
      signal: AbortSignal | undefined;
    const authenticate = async (_input: unknown, request?: AuthRequestOptions) => {
      signal = request?.signal;
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      dispatched++;
      return authReply.promise;
    };
    const session = new SessionModel(port({ [operation]: authenticate }), async () => {
      protectionReads++;
      protectionStarted.resolve();
      return securityReply.promise;
    });
    await session.refresh();
    const f = login(session);
    try {
      const pending = f.flow.authenticate(
        (request) =>
          operation === "signIn"
            ? session.signIn(credentials, request)
            : session.signUp({ ...credentials, name: account.name }, request),
        operation === "signIn" ? "selected" : "created",
      );
      assert.equal(dispatched, 1, "the mounted form must dispatch a live credential request");
      assert.equal(signal?.aborted, false);
      assert.equal(session.status.peek(), "signed-out");
      assert.equal(session.pending.peek(), true);
      assert.equal(f.mounted(), true);
      authReply.resolve(account);
      await protectionStarted.promise;
      assert.equal(protectionReads, 1);
      assert.equal(session.status.peek(), "signed-out");
      assert.equal(session.user.peek(), null);
      assert.equal(session.primaryUser.peek(), null);
      assert.equal(f.privateCalls(), 0);
      securityReply.resolve(
        protection(operation === "signIn" ? "challenge-required" : "setup-required"),
      );
      await pending;
      assert.equal(
        session.status.peek(),
        operation === "signIn" ? "challenge-required" : "setup-required",
      );
      assert.equal(session.primaryUser.peek()?.id, account.id);
      assert.equal(session.user.peek(), null);
      assert.equal(session.pending.peek(), false);
      assert.equal(f.privateCalls(), 0);
      assert.equal(f.mounted(), false, "only the completed server state leaves authentication");
    } finally {
      authReply.resolve(account);
      securityReply.resolve(protection("challenge-required"));
      f.dispose();
    }
  });
}

test("invalid credentials stay in the mounted form and a retry reaches the server", async () => {
  let calls = 0;
  const session = new SessionModel(
    port({
      signIn: async () => {
        if (++calls === 1)
          throw new ApiError(401, "invalid_email_or_password", "Invalid credentials");
        return account;
      },
    }),
    async () => protection("challenge-required"),
  );
  await session.refresh();
  const f = login(session);
  try {
    assert.equal(
      await f.flow.authenticate((request) => session.signIn(credentials, request), "selected"),
      false,
    );
    assert.equal(session.status.peek(), "signed-out");
    assert.equal(session.pending.peek(), false);
    assert.equal(session.error.peek(), "Invalid credentials");
    assert.equal(f.mounted(), true);
    await f.flow.authenticate((request) => session.signIn(credentials, request), "selected");
    assert.equal(calls, 2);
    assert.equal(session.status.peek(), "challenge-required");
    assert.equal(session.error.peek(), null);
    assert.equal(f.privateCalls(), 0);
  } finally {
    f.dispose();
  }
});

test("initial and foreground session checks close private authority without showing signed-out", async () => {
  let reply = deferred<SessionUser | null>();
  const securityReply = deferred<AccountSecurityStatus>();
  let security = protection("assured"),
    holdProtection = false;
  const session = new SessionModel(port({ getSession: () => reply.promise }), () =>
    holdProtection ? securityReply.promise : Promise.resolve(security),
  );
  const observed: string[] = [];
  const stop = effect(() => {
    observed.push(session.status.value);
  });
  try {
    const initial = session.refresh();
    assert.equal(session.status.peek(), "unknown");
    assert.equal(session.user.peek(), null);
    assert.equal(observed.includes("signed-out"), false);
    reply.resolve(account);
    assert.equal(await initial, true);
    assert.equal(session.user.peek()?.id, account.id);
    reply = deferred<SessionUser | null>();
    holdProtection = true;
    const foreground = session.refresh({ fresh: true });
    assert.equal(session.status.peek(), "unknown");
    assert.equal(session.user.peek(), null);
    reply.resolve(account);
    await Promise.resolve();
    assert.equal(session.status.peek(), "unknown");
    assert.equal(session.user.peek(), null);
    security = protection("challenge-required");
    securityReply.resolve(security);
    assert.equal(await foreground, true);
    assert.equal(session.status.peek(), "challenge-required");
    assert.equal(session.user.peek(), null);
    assert.equal(observed.includes("signed-out"), false);
  } finally {
    reply.resolve(null);
    securityReply.resolve(protection("challenge-required"));
    stop();
    session[Symbol.dispose]();
  }
});

test("leaving a signed-out credential attempt cancels a late success without stranding startup", async () => {
  const reply = deferred<SessionUser>();
  let signal: AbortSignal | undefined,
    protectionReads = 0;
  const session = new SessionModel(
    port({
      signIn: (_input, request) => {
        signal = request?.signal;
        return reply.promise;
      },
    }),
    async () => {
      protectionReads++;
      return protection("assured");
    },
  );
  await session.refresh();
  const f = login(session);
  try {
    const pending = f.flow.authenticate(
      (request) => session.signIn(credentials, request),
      "selected",
    );
    f.flow.request.value = null;
    assert.equal(signal?.aborted, true);
    assert.equal(session.pending.peek(), false);
    assert.equal(session.status.peek(), "signed-out");
    reply.resolve(account);
    assert.equal(await pending, false);
    assert.equal(session.user.peek(), null);
    assert.equal(protectionReads, 0);
    assert.equal(f.privateCalls(), 0);
  } finally {
    reply.resolve(account);
    f.dispose();
  }
});

test("a verification check keeps private authority mounted and changes only the verified flag", async () => {
  const unverified = { ...account, emailVerified: false };
  let reply: SessionUser | null = unverified;
  const requests: (AuthRequestOptions | undefined)[] = [];
  const session = new SessionModel(
    port({
      getSession: async (request) => {
        requests.push(request);
        return reply;
      },
    }),
    async () => protection("assured"),
  );
  const observed: string[] = [];
  const stop = effect(() => {
    observed.push(session.status.value);
  });
  try {
    assert.equal(await session.refresh(), true);
    const revision = session.revision.peek();
    observed.length = 0;
    // Still unconfirmed: nothing changes.
    assert.equal(await session.refreshVerification(), false);
    assert.equal(session.user.peek()?.emailVerified, false);
    reply = { ...account, emailVerified: true };
    assert.equal(await session.refreshVerification(), true);
    assert.equal(session.user.peek()?.emailVerified, true);
    assert.equal(session.primaryUser.peek()?.emailVerified, true);
    assert.equal(session.status.peek(), "signed-in");
    assert.equal(session.revision.peek(), revision);
    assert.deepEqual(observed, []);
    assert.equal(requests.at(-1)?.fresh, true);
    // Verified accounts never re-read.
    const calls = requests.length;
    assert.equal(await session.refreshVerification(), false);
    assert.equal(requests.length, calls);
  } finally {
    stop();
    session[Symbol.dispose]();
  }
});

test("a verification check that finds another identity takes the full gated refresh", async () => {
  let reply: SessionUser | null = { ...account, emailVerified: false };
  const session = new SessionModel(port({ getSession: async () => reply }), async () =>
    protection("assured"),
  );
  try {
    assert.equal(await session.refresh(), true);
    reply = null;
    assert.equal(await session.refreshVerification(), true);
    assert.equal(session.status.peek(), "signed-out");
    assert.equal(session.user.peek(), null);
  } finally {
    session[Symbol.dispose]();
  }
});

test("a start-up read asks for protection alongside the session and drops it when signed out", async () => {
  for (const signedIn of [true, false]) {
    const reply = deferred<SessionUser | null>();
    let protectionReads = 0;
    const session = new SessionModel(port({ getSession: () => reply.promise }), async () => {
      protectionReads++;
      return protection("assured");
    });
    try {
      const refreshed = session.refresh(undefined, { expectSession: true });
      assert.equal(protectionReads, 1, "the protection read does not wait for the session");
      reply.resolve(signedIn ? account : null);
      assert.equal(await refreshed, true);
      assert.equal(session.status.peek(), signedIn ? "signed-in" : "signed-out");
      assert.equal(session.protection.peek()?.state ?? null, signedIn ? "assured" : null);
    } finally {
      session[Symbol.dispose]();
    }
  }
});
