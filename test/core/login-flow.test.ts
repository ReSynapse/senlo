import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, createApiClient } from "../../src/core/api/client.ts";
import {
  betterAuthPort,
  type AuthPort,
  type BetterAuthClientLike,
} from "../../src/core/auth/port.ts";
import { sessionApiOptions } from "../../src/core/auth/session-api.ts";
import type { SessionUser } from "../../src/core/contracts/session.ts";
import { LoginFlowModel, type SsoPort } from "../../src/core/models/login-flow.ts";
import { SessionModel } from "../../src/core/models/session.ts";

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const user = (id: string): SessionUser => ({
  id,
  name: id,
  email: `${id}@example.test`,
  emailVerified: false,
});
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
function fixture(
  fetcher: typeof fetch = async () => response({ redirect: true, url: "/consent?signed=yes" }),
  sso?: SsoPort,
) {
  const counts = { signIn: 0, signUp: 0 },
    port: AuthPort = {
      getSession: async () => null,
      signIn: async () => {
        counts.signIn++;
        return user("owner");
      },
      signUp: async () => {
        counts.signUp++;
        return user("owner");
      },
      signOut: async () => {},
      requestPasswordReset: async () => {},
      resetPassword: async () => {},
      sendVerificationEmail: async () => {},
    };
  const session = new SessionModel(port),
    api = createApiClient({ baseUrl: "", fetch: fetcher, ...sessionApiOptions(session) }),
    model = new LoginFlowModel(api, session, sso);
  model.request.value = {
    oauthQuery: "client_id=assistant&sig=signed%2Brequest&state=first",
    next: "/app",
  };
  return {
    model,
    session,
    api,
    port,
    counts,
    dispose() {
      model[Symbol.dispose]();
      session[Symbol.dispose]();
    },
  };
}

test("replacement requests, account changes and disposal cancel late continuation redirects and failures", async () => {
  for (const change of ["request", "account", "dispose"] as const) {
    const delayed = deferred<Response>();
    const f = fixture(() => delayed.promise);
    const login = f.model.authenticate(
      (options) =>
        f.session.signIn({ email: "owner@example.test", password: "password-123" }, options),
      "selected",
    );
    while (!f.model.continuing.peek()) await Promise.resolve();
    if (change === "request")
      f.model.request.value = { oauthQuery: "client_id=other&sig=new", next: "/app" };
    if (change === "account") {
      f.port.signIn = async () => user("different");
      await f.session.signIn({ email: "different@example.test", password: "password-123" });
    }
    if (change === "dispose") f.model[Symbol.dispose]();
    delayed.resolve(response({ redirect: true, url: "https://client.test/obsolete" }));
    assert.equal(await login, false);
    assert.equal(f.model.takeNavigation(), null);
    assert.equal(f.model.hasConnection.peek(), false);
    assert.equal(f.model.continuing.peek(), false);
    if (change !== "dispose") f.model[Symbol.dispose]();
    f.session[Symbol.dispose]();
  }
});

test("expired requests stop retrying while normal login routes internally without a provider request", async () => {
  const f = fixture(async () => response({}, 400));
  try {
    assert.equal(
      await f.model.authenticate(
        (request) =>
          f.session.signIn({ email: "owner@example.test", password: "password-123" }, request),
        "selected",
      ),
      false,
    );
    assert.equal(f.model.retryable.peek(), false);
    assert.match(f.model.error.peek()!, /Restart it from your client/);
    assert.equal(await f.model.resume(), false);
    f.model.request.value = { oauthQuery: null, next: "/app/team" };
    assert.equal(
      await f.model.authenticate(
        (request) =>
          f.session.signIn({ email: "owner@example.test", password: "password-123" }, request),
        "selected",
      ),
      true,
    );
    assert.deepEqual(f.model.takeNavigation(), { kind: "internal", url: "/app/team" });
  } finally {
    f.dispose();
  }
});

test("session mutations, expiration and new logins reject older reads/successes/errors", async () => {
  const f = fixture(),
    read = deferred<SessionUser | null>(),
    older = deferred<SessionUser>();
  try {
    f.port.getSession = () => read.promise;
    const loading = f.session.refresh();
    await f.session.signIn({ email: "owner@example.test", password: "password-123" });
    read.resolve(null);
    assert.equal(await loading, false);
    assert.equal(f.session.user.peek()?.id, "owner");
    f.port.signIn = () => older.promise;
    const signing = f.session.signIn({ email: "old@example.test", password: "password-123" });
    f.session.expire();
    older.resolve(user("old"));
    assert.equal(await signing, false);
    assert.equal(f.session.status.peek(), "signed-out");
    const failed = deferred<SessionUser>();
    f.port.signIn = () => failed.promise;
    const first = f.session.signIn({ email: "old@example.test", password: "password-123" });
    f.port.signIn = async () => user("new");
    await f.session.signIn({ email: "new@example.test", password: "password-123" });
    failed.reject(new ApiError(401, "invalid", "Old account failure"));
    assert.equal(await first, false);
    assert.equal(f.session.user.peek()?.id, "new");
    assert.equal(f.session.error.peek(), null);
    assert.equal(f.session.pending.peek(), false);
  } finally {
    f.dispose();
  }
});

test("a late or aborted 401 cannot expire a newer web/native session", async () => {
  const delayed = deferred<Response>(),
    f = fixture(() => delayed.promise);
  try {
    await f.session.signIn({ email: "owner@example.test", password: "password-123" });
    const { publicOAuthClient } = await import("../../src/core/contracts/oauth.ts");
    const pending = f.api.call(publicOAuthClient, { query: { client_id: "old-request" } });
    f.port.signIn = async () => user("new");
    await f.session.signIn({ email: "new@example.test", password: "password-123" });
    delayed.resolve(response({}, 401));
    await assert.rejects(pending, ApiError);
    assert.equal(f.session.user.peek()?.id, "new");
    const controller = new AbortController();
    controller.abort();
    let dispatched = 0;
    const api = createApiClient({
      baseUrl: "",
      fetch: async () => {
        dispatched++;
        return response({}, 401);
      },
      ...sessionApiOptions(f.session),
    });
    await assert.rejects(
      api.call(publicOAuthClient, { query: { client_id: "aborted" }, signal: controller.signal }),
      { name: "AbortError" },
    );
    assert.equal(dispatched, 0);
    assert.equal(f.session.user.peek()?.id, "new");
    await assert.rejects(
      api.call(publicOAuthClient, { query: { client_id: "current" } }),
      ApiError,
    );
    assert.equal(f.session.status.peek(), "signed-out");
  } finally {
    f.dispose();
  }
});

test("aborted credential requests do not start a follow-up session read", async () => {
  const controller = new AbortController();
  let reads = 0;
  const client = {
    getSession: async () => {
      reads++;
      return { data: { user: user("owner") }, error: null };
    },
    signUp: {
      email: async (input: { fetchOptions?: { signal?: AbortSignal } }) => {
        assert.equal(input.fetchOptions?.signal, controller.signal);
        controller.abort();
        return { data: {}, error: null };
      },
    },
  } as unknown as BetterAuthClientLike;
  const port = betterAuthPort(client);
  await assert.rejects(
    port.signUp(
      { name: "owner", email: "owner@example.test", password: "password-123" },
      { signal: controller.signal },
    ),
    { name: "AbortError" },
  );
  assert.equal(reads, 0);
});
