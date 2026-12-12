import assert from "node:assert/strict";
import { test } from "node:test";
import { effect } from "@preact/signals-core";
import { createAuthClient } from "better-auth/client";
import { organizationClient } from "better-auth/client/plugins";
import { betterAuthPort } from "../../src/core/auth/port.ts";
import { betterAuthOrganizationPort } from "../../src/core/auth/organization-port.ts";
import { createApiClient } from "../../src/core/api/client.ts";
import {
  getAccountSecurity,
  type AccountSecurityStatus,
} from "../../src/core/contracts/account-security.ts";
import { SessionModel } from "../../src/core/models/session.ts";
import { OrganizationsModel } from "../../src/core/models/organizations.ts";
import { LoginFlowModel } from "../../src/core/models/login-flow.ts";
import { ForegroundRefreshModel } from "../../src/core/models/foreground-refresh.ts";
import { createNativeSessionFetch } from "../../apps/mobile/src/native-session-fetch.ts";
import { computed } from "@preact/signals-core";

const origin = "https://foreground.test";
const A = { id: "account-a", name: "Synthetic A", email: "a@example.test", emailVerified: true },
  B = { id: "account-b", name: "Synthetic B", email: "b@example.test", emailVerified: true };
const security: AccountSecurityStatus = {
  state: "assured",
  mandatory: true,
  operatorRecoveryRequired: false,
  enrolled: true,
  emailVerified: true,
  primaryReady: true,
  repairReady: false,
  passwordAvailable: true,
  pendingEnrollment: false,
  recentUntil: null,
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const tick = () => new Promise<void>((done) => setTimeout(done, 0));
async function until(check: () => boolean) {
  for (let n = 0; n < 100; n++) {
    if (check()) return;
    await tick();
  }
  assert.fail("Expected bounded model settlement");
}
function fixture(
  onReady?: (
    request: import("../../src/core/models/foreground-refresh.ts").ForegroundRefreshReady,
  ) => void,
  appMembership?: "legacy" | "corrected",
) {
  let session: SessionModel,
    account: typeof A | null = A,
    epoch = 0,
    flow = false,
    authReads = 0,
    protections = 0,
    failGet = false,
    suspended = 0,
    nextHold: {
      at: number;
      entered: ReturnType<typeof deferred<void>>;
      release: ReturnType<typeof deferred<void>>;
    } | null = null,
    cookieHold: {
      entered: ReturnType<typeof deferred<void>>;
      release: ReturnType<typeof deferred<void>>;
    } | null = null,
    credentialHold: {
      entered: ReturnType<typeof deferred<void>>;
      release: ReturnType<typeof deferred<void>>;
    } | null = null,
    login: LoginFlowModel | null = null;
  const calls: { path: string; method: string; fresh: boolean; status: number }[] = [],
    ready: string[] = [],
    refreshDuringCredentials: boolean[] = [];
  const readCookie = async () => {
    const held = cookieHold;
    if (held) {
      cookieHold = null;
      held.entered.resolve();
      await held.release.promise;
    }
    return "better-auth.session_token=synthetic";
  };
  const transport = createNativeSessionFetch({
    origin,
    context: () => JSON.stringify([epoch, session?.revision.peek() ?? 0]),
    getCookie: readCookie,
    persist() {
      assert.fail("Read reconciliation must not persist a synthetic cookie mutation");
    },
    fetch: async (url, init) => {
      const target = new URL(String(url)),
        path = target.pathname,
        method = init?.method ?? "GET";
      const captured = account;
      let status = 200,
        payload: unknown;
      if (path === "/api/auth/get-session") {
        const number = ++authReads,
          hold = nextHold;
        if (hold && hold.at === number) {
          nextHold = null;
          hold.entered.resolve();
          await hold.release.promise;
        }
        if (failGet) {
          failGet = false;
          status = 503;
          payload = { code: "UNAVAILABLE", message: "Synthetic offline read" };
        } else
          payload = captured
            ? { user: captured, session: { id: "synthetic", expiresAt: "2037-01-01T00:00:00Z" } }
            : null;
      } else if (path === "/api/account-security") {
        protections++;
        payload = security;
      } else if (path === "/api/auth/sign-out") {
        const hold = credentialHold;
        if (hold) {
          credentialHold = null;
          hold.entered.resolve();
          await hold.release.promise;
        }
        account = null;
        payload = {};
      } else if (path === "/api/auth/sign-in/email" || path === "/api/auth/sign-up/email") {
        const hold = credentialHold;
        if (hold) {
          credentialHold = null;
          hold.entered.resolve();
          await hold.release.promise;
        }
        account = JSON.parse(String(init?.body)).email === B.email ? B : A;
        payload = { user: account };
      } else if (path === "/api/auth/organization/list")
        payload = [{ id: "workspace", name: "Workspace", slug: "workspace" }];
      else if (path === "/api/auth/organization/get-full-organization")
        payload = {
          id: "workspace",
          name: "Workspace",
          slug: "workspace",
          members: [
            {
              id: "member",
              userId: captured!.id,
              role: "owner",
              user: { name: captured!.name, email: captured!.email },
            },
          ],
          invitations: [],
        };
      else throw new Error("Unexpected synthetic path");
      calls.push({
        path,
        method,
        fresh: target.searchParams.get("disableCookieCache") === "true",
        status,
      });
      return Response.json(payload, { status });
    },
  });
  const client = createAuthClient({
    baseURL: origin,
    basePath: "/api/auth",
    fetchOptions: { customFetchImpl: transport.sdkFetch, hookOptions: { cloneResponse: false } },
    plugins: [
      organizationClient(),
      {
        id: "synthetic-native-headers",
        fetchPlugins: [
          {
            id: "synthetic-native-headers",
            name: "Synthetic native headers",
            async init(url, options) {
              const raw = options?.headers;
              const headers = raw instanceof Headers ? new Headers(raw) : new Headers();
              if (raw && !(raw instanceof Headers))
                for (const [name, value] of Object.entries(raw))
                  if (value !== undefined) headers.set(name, value);
              headers.set("Cookie", await readCookie());
              return { url, options: { ...options, headers } };
            },
            hooks: { onSuccess: (context) => transport.runSdk(context, () => {}) },
          },
        ],
      },
    ],
  });
  const api = createApiClient({
    baseUrl: origin,
    fetch: transport.fetch,
    headers: async () => ({ Cookie: await readCookie() }),
  });
  const auth = betterAuthPort(client);
  session = new SessionModel(auth, (request) =>
    api.call(getAccountSecurity, { signal: request?.signal }),
  );
  const organizations = new OrganizationsModel(
    betterAuthOrganizationPort(client),
    computed(() => session.user.value?.id),
  );
  const coordinator = new ForegroundRefreshModel({
    initiallyActive: true,
    pending: () => session.pending.peek(),
    readPending: () => session.isRefreshing.peek(),
    externalFlow: () => flow,
    account: () => session.primaryUser.peek()?.id ?? null,
    authority: () => session.revision.peek(),
    isReady: (id) =>
      session.status.peek() === "signed-in" &&
      session.user.peek()?.id === id &&
      !session.pending.peek(),
    refresh: (request) => {
      refreshDuringCredentials.push(Boolean(login?.authenticating.peek()));
      return session.refresh(request);
    },
    suspend: () => {
      epoch++;
      suspended++;
    },
    // Mirror SessionGate's two real triggers for the controlled legacy case.
    // Corrected App keeps only its existing account/status effect below.
    onReady:
      appMembership === "corrected"
        ? undefined
        : async (request) => {
            if (!request.isCurrent()) return;
            ready.push(request.account);
            onReady?.(request);
            if (!appMembership || !organizations.busy.peek()) await organizations.load();
          },
  });
  const notify = effect(() => {
    void session.pending.value;
    void session.isRefreshing.value;
    coordinator.notifyExternalState();
  });
  // This is the existing SessionGate effect: observe both dependencies even
  // while signed out, and reload memberships whenever native assurance returns.
  const appMembershipEffect = appMembership
    ? effect(() => {
        const user = session.user.value?.id,
          status = session.status.value;
        if (user && status === "signed-in") void organizations.load();
      })
    : () => {};
  return {
    session,
    organizations,
    coordinator,
    auth,
    calls,
    ready,
    refreshDuringCredentials,
    seed: async () => {
      assert.equal(await session.refresh({ fresh: true }), true);
      if (appMembership) await until(() => organizations.status.peek() === "ready");
      else await organizations.load();
    },
    holdNext() {
      const hold = { at: authReads + 1, entered: deferred<void>(), release: deferred<void>() };
      nextHold = hold;
      return hold;
    },
    holdCookie() {
      const hold = { entered: deferred<void>(), release: deferred<void>() };
      cookieHold = hold;
      return hold;
    },
    holdCredentials() {
      const hold = { entered: deferred<void>(), release: deferred<void>() };
      credentialHold = hold;
      return hold;
    },
    failNext() {
      failGet = true;
    },
    suspendLegacy() {
      epoch++;
    },
    setFlow(value: boolean) {
      flow = value;
      coordinator.notifyExternalState();
    },
    counts: () => ({ authReads, protections, suspended }),
    newLogin() {
      login = new LoginFlowModel(api, session);
      login.request.value = { oauthQuery: null, next: "/app" };
      return login;
    },
    dispose() {
      appMembershipEffect();
      notify();
      coordinator[Symbol.dispose]();
      login?.[Symbol.dispose]();
      organizations[Symbol.dispose]();
      session[Symbol.dispose]();
    },
  };
}

test("an invalidated owned GET settles before one fresh security and membership reconciliation", async () => {
  const f = fixture();
  try {
    await f.seed();
    const before = f.counts(),
      hold = f.holdNext();
    assert.equal(f.coordinator.requestRefresh(), true);
    await hold.entered.promise;
    assert.equal(f.session.status.peek(), "unknown");
    assert.equal(f.session.user.peek(), null);
    f.coordinator.setActive(false);
    f.coordinator.setActive(true);
    assert.equal(f.coordinator.queued.peek(), true);
    assert.equal(f.counts().authReads, before.authReads + 1);
    hold.release.resolve();
    await until(
      () =>
        f.counts().authReads === before.authReads + 2 &&
        !f.coordinator.running.peek() &&
        f.organizations.status.peek() === "ready",
    );
    assert.equal(f.session.status.peek(), "signed-in");
    assert.equal(f.session.error.peek(), null);
    assert.equal(f.counts().protections, before.protections + 1);
    assert.deepEqual(f.ready, [A.id]);
    assert.equal(f.coordinator.queued.peek(), false);
    assert.equal(
      f.calls.every((call) => call.method === "GET" && call.status === 200),
      true,
    );
    assert.equal(
      f.calls.filter((call) => call.path === "/api/auth/get-session").every((call) => call.fresh),
      true,
    );
  } finally {
    f.dispose();
  }
});

test("repeated inactive/active epochs coalesce and never overlap the held owned promise", async () => {
  const f = fixture();
  try {
    await f.seed();
    const before = f.counts(),
      hold = f.holdNext();
    f.coordinator.requestRefresh();
    await hold.entered.promise;
    for (let n = 0; n < 4; n++) {
      f.coordinator.setActive(false);
      f.coordinator.setActive(true);
    }
    assert.equal(f.counts().authReads, before.authReads + 1);
    hold.release.resolve();
    await until(
      () => f.counts().authReads === before.authReads + 2 && !f.coordinator.running.peek(),
    );
    await tick();
    assert.equal(f.counts().authReads, before.authReads + 2);
    assert.deepEqual(f.ready, [A.id]);
  } finally {
    f.dispose();
  }
});

test("disposing a held owned read keeps private access closed and starts no replacement", async () => {
  const f = fixture();
  try {
    await f.seed();
    const before = f.counts(),
      hold = f.holdNext();
    f.coordinator.requestRefresh();
    await hold.entered.promise;
    f.coordinator.setActive(false);
    f.coordinator.setActive(true);
    f.coordinator[Symbol.dispose]();
    hold.release.resolve();
    await tick();
    await tick();
    assert.equal(f.session.user.peek(), null);
    assert.equal(f.session.status.peek(), "unknown");
    assert.equal(f.counts().authReads, before.authReads + 1);
    assert.deepEqual(f.ready, []);
    assert.equal(f.coordinator.requestRefresh(), false);
  } finally {
    f.dispose();
  }
});

test("ordinary network refusal remains Retry connection rather than an automatic retry loop", async () => {
  const f = fixture();
  try {
    await f.seed();
    const before = f.counts();
    f.failNext();
    f.coordinator.requestRefresh();
    await until(() => !f.coordinator.running.peek());
    await tick();
    await tick();
    f.coordinator.notifyExternalState();
    await tick();
    assert.equal(f.session.status.peek(), "unavailable");
    assert.equal(f.session.user.peek(), null);
    assert.equal(f.counts().authReads, before.authReads + 1);
    assert.equal(f.coordinator.queued.peek(), false);
    assert.deepEqual(f.ready, []);
    assert.equal(f.coordinator.requestRefresh(), true);
    await until(() => !f.coordinator.running.peek());
    assert.equal(f.session.status.peek(), "signed-in");
  } finally {
    f.dispose();
  }
});

test("late asynchronous native-cookie lookup cannot dispatch an invalidated owned read", async () => {
  const f = fixture();
  try {
    await f.seed();
    const before = f.counts(),
      hold = f.holdCookie();
    f.coordinator.requestRefresh();
    await hold.entered.promise;
    f.coordinator.setActive(false);
    f.coordinator.setActive(true);
    assert.equal(f.counts().authReads, before.authReads);
    hold.release.resolve();
    await until(
      () => f.counts().authReads === before.authReads + 1 && !f.coordinator.running.peek(),
    );
    assert.equal(f.session.status.peek(), "signed-in");
    assert.deepEqual(f.ready, [A.id]);
  } finally {
    f.dispose();
  }
});

for (const operation of ["signIn", "signUp"] as const) {
  test(`active entry does not interrupt or replay an external ${operation} or its LoginFlow settlement`, async () => {
    const f = fixture();
    let credentials: Promise<boolean> | undefined;
    try {
      await f.seed();
      await f.session.signOut();
      const login = f.newLogin(),
        hold = f.holdCredentials(),
        before = f.counts();
      f.coordinator.setActive(false);
      credentials = login.authenticate(
        (request) =>
          operation === "signIn"
            ? f.session.signIn({ email: A.email, password: "synthetic-password" }, request)
            : f.session.signUp(
                { email: A.email, name: A.name, password: "synthetic-password" },
                request,
              ),
        "selected",
      );
      await hold.entered.promise;
      assert.equal(f.session.isRefreshing.peek(), false);
      f.coordinator.setActive(true);
      f.coordinator.notifyExternalState();
      assert.equal(f.coordinator.running.peek(), false);
      assert.equal(f.coordinator.queued.peek(), false);
      assert.equal(login.authenticating.peek(), true);
      hold.release.resolve();
      assert.equal(await credentials, true);
      assert.equal(login.authenticating.peek(), false);
      assert.equal(login.takeNavigation()?.url, "/app");
      await tick();
      await tick();
      assert.equal(f.counts().authReads, before.authReads + 1);
      assert.equal(f.refreshDuringCredentials.length, 0);
      assert.equal(
        f.calls.filter(
          (call) =>
            call.path === `/api/auth/${operation === "signIn" ? "sign-in" : "sign-up"}/email`,
        ).length,
        1,
      );
    } finally {
      f.dispose();
    }
  });
}

for (const next of [A, B]) {
  test(`owned-read ABA waits for credential settlement before reconciling ${next.id}`, async () => {
    const f = fixture();
    let credentials: Promise<boolean> | undefined;
    try {
      await f.seed();
      const hold = f.holdNext();
      f.coordinator.requestRefresh();
      await hold.entered.promise;
      f.coordinator.setActive(false);
      f.coordinator.setActive(true);
      await f.session.signOut();
      const login = f.newLogin(),
        credentialHold = f.holdCredentials();
      credentials = login.authenticate(
        (request) =>
          f.session.signIn({ email: next.email, password: "synthetic-password" }, request),
        "selected",
      );
      await credentialHold.entered.promise;
      hold.release.resolve();
      await tick();
      assert.equal(f.coordinator.running.peek(), false);
      assert.equal(f.coordinator.queued.peek(), true);
      assert.equal(login.authenticating.peek(), true);
      assert.equal(f.session.isRefreshing.peek(), false);
      credentialHold.release.resolve();
      assert.equal(await credentials, true);
      assert.equal(login.authenticating.peek(), false);
      assert.equal(login.takeNavigation()?.url, "/app");
      await until(() => f.ready.includes(next.id) && !f.coordinator.running.peek());
      assert.deepEqual(f.ready, [next.id]);
      assert.equal(f.session.user.peek()?.id, next.id);
      assert.equal(
        f.refreshDuringCredentials.every((value) => value === false),
        true,
      );
      assert.equal(f.calls.filter((call) => call.path === "/api/auth/sign-in/email").length, 1);
    } finally {
      f.dispose();
    }
  });
}

test("OAuth flows block foreground reads without being cleared or replayed", async () => {
  const f = fixture();
  try {
    await f.seed();
    const before = f.counts();
    f.setFlow(true);
    f.coordinator.setActive(false);
    f.coordinator.setActive(true);
    assert.equal(f.coordinator.running.peek(), false);
    assert.equal(f.coordinator.queued.peek(), false);
    f.setFlow(false);
    await tick();
    await tick();
    assert.equal(f.counts().authReads, before.authReads);
    const hold = f.holdNext();
    f.coordinator.requestRefresh();
    await hold.entered.promise;
    f.coordinator.setActive(false);
    f.setFlow(true);
    f.coordinator.setActive(true);
    hold.release.resolve();
    await until(() => !f.coordinator.running.peek());
    await tick();
    assert.equal(f.coordinator.queued.peek(), true);
    assert.equal(f.counts().authReads, before.authReads + 1);
    f.setFlow(false);
    await until(
      () => f.counts().authReads === before.authReads + 2 && !f.coordinator.running.peek(),
    );
    assert.equal(f.session.status.peek(), "signed-in");
  } finally {
    f.dispose();
  }
});

test("direct SDK getSession calls are not the mount-atom deduplicated session path", async () => {
  const f = fixture();
  try {
    await f.seed();
    const before = f.counts(),
      hold = f.holdNext();
    const first = f.auth.getSession({ fresh: true });
    await hold.entered.promise;
    const second = f.auth.getSession({ fresh: true });
    assert.equal((await second)?.id, A.id);
    assert.equal(f.counts().authReads, before.authReads + 2);
    hold.release.resolve();
    assert.equal((await first)?.id, A.id);
  } finally {
    f.dispose();
  }
});

test("retained onReady authority cannot resurrect after same-account sign-out/sign-in", async () => {
  let retained:
    | import("../../src/core/models/foreground-refresh.ts").ForegroundRefreshReady
    | undefined;
  const f = fixture((request) => {
    retained = request;
  });
  try {
    await f.seed();
    f.coordinator.requestRefresh();
    await until(() => Boolean(retained) && !f.coordinator.running.peek());
    assert.equal(retained!.isCurrent(), true);
    await f.session.signOut();
    assert.equal(await f.session.signIn({ email: A.email, password: "synthetic-password" }), true);
    assert.equal(f.session.user.peek()?.id, A.id);
    assert.equal(retained!.isCurrent(), false);
    assert.equal(retained!.signal.aborted, true);
  } finally {
    f.dispose();
  }
});

test("external pending during synchronous onReady invalidates the still-settling read continuation", async () => {
  let retained:
    | import("../../src/core/models/foreground-refresh.ts").ForegroundRefreshReady
    | undefined;
  let credential: Promise<boolean> | undefined;
  let held: ReturnType<ReturnType<typeof fixture>["holdCredentials"]> | undefined;
  const f = fixture((request) => {
    retained = request;
    held = f.holdCredentials();
    credential = f.session.signIn({ email: A.email, password: "synthetic-password" });
  });
  try {
    await f.seed();
    f.coordinator.requestRefresh();
    await until(() => Boolean(held));
    await held!.entered.promise;
    assert.equal(retained!.signal.aborted, true);
    assert.equal(retained!.isCurrent(), false);
    held!.release.resolve();
    assert.equal(await credential, true);
    assert.equal(f.session.user.peek()?.id, A.id);
    assert.equal(retained!.isCurrent(), false);
  } finally {
    held?.release.resolve();
    f.dispose();
  }
});

test("foreground queues one fresh reconciliation after an externally owned read settles", async () => {
  const f = fixture();
  const controller = new AbortController();
  try {
    await f.seed();
    const before = f.counts(),
      hold = f.holdNext();
    const external = f.session.refresh({ fresh: true, signal: controller.signal });
    await hold.entered.promise;
    assert.equal(f.session.isRefreshing.peek(), true);
    f.coordinator.setActive(false);
    f.coordinator.setActive(true);
    for (let n = 0; n < 3; n++) {
      f.coordinator.setActive(false);
      f.coordinator.setActive(true);
    }
    assert.equal(controller.signal.aborted, false, "external read is never aborted by coordinator");
    assert.equal(f.coordinator.running.peek(), false);
    assert.equal(f.coordinator.queued.peek(), true);
    await tick();
    assert.equal(f.counts().authReads, before.authReads + 1);
    hold.release.resolve();
    assert.equal(await external, false, "old native-context response cannot publish success");
    await until(
      () =>
        f.counts().authReads === before.authReads + 2 &&
        !f.coordinator.running.peek() &&
        f.organizations.status.peek() === "ready",
    );
    assert.equal(f.session.isRefreshing.peek(), false);
    assert.equal(f.session.status.peek(), "signed-in");
    assert.equal(f.session.error.peek(), null);
    assert.equal(f.counts().protections, before.protections + 1);
    assert.deepEqual(f.ready, [A.id]);
    assert.equal(
      f.calls.every((call) => call.method === "GET" && call.status === 200),
      true,
    );
  } finally {
    f.dispose();
  }
});

test("held sign-out is not a read and never gains foreground retry demand", async () => {
  const f = fixture();
  const controller = new AbortController();
  let held: ReturnType<typeof f.holdCredentials> | undefined;
  try {
    await f.seed();
    const before = f.counts();
    held = f.holdCredentials();
    const pending = f.session.signOut({ signal: controller.signal });
    await held.entered.promise;
    assert.equal(f.session.pending.peek(), true);
    assert.equal(f.session.isRefreshing.peek(), false);
    f.coordinator.setActive(false);
    f.coordinator.setActive(true);
    assert.equal(controller.signal.aborted, false);
    assert.equal(f.coordinator.queued.peek(), false);
    assert.equal(f.coordinator.running.peek(), false);
    held.release.resolve();
    // Native context change may reject the old response. Neither that failure
    // nor credential settlement authorizes replay or an extra automatic GET.
    await pending;
    await tick();
    await tick();
    assert.equal(f.counts().authReads, before.authReads);
    assert.equal(f.calls.filter((call) => call.path === "/api/auth/sign-out").length, 1);
    assert.deepEqual(f.ready, []);
  } finally {
    held?.release.resolve();
    f.dispose();
  }
});

for (const action of ["cancel", "suspend", "expire", "dispose"] as const) {
  test(`read classification clears on ${action} and a late result cannot restore it`, async () => {
    const f = fixture(),
      controller = new AbortController();
    try {
      await f.seed();
      const held = f.holdNext();
      const pending = f.session.refresh({ fresh: true, signal: controller.signal });
      await held.entered.promise;
      assert.equal(f.session.isRefreshing.peek(), true);
      if (action === "cancel") controller.abort();
      if (action === "suspend") f.session.suspendProtection();
      if (action === "expire") f.session.expire();
      if (action === "dispose") f.session[Symbol.dispose]();
      assert.equal(f.session.isRefreshing.peek(), false);
      held.release.resolve();
      assert.equal(await pending, false);
      assert.equal(f.session.isRefreshing.peek(), false);
    } finally {
      f.dispose();
    }
  });
}

test("external read idle without a foreground epoch never creates retry demand", async () => {
  const f = fixture();
  try {
    await f.seed();
    const before = f.counts(),
      held = f.holdNext();
    const pending = f.session.refresh({ fresh: true });
    await held.entered.promise;
    f.coordinator.notifyExternalState();
    held.release.resolve();
    assert.equal(await pending, true);
    await tick();
    await tick();
    assert.equal(f.counts().authReads, before.authReads + 1);
    assert.equal(f.coordinator.queued.peek(), false);
    assert.deepEqual(f.ready, []);
  } finally {
    f.dispose();
  }
});

test("an external read under an OAuth flow cannot acquire foreground replay demand", async () => {
  const f = fixture();
  try {
    await f.seed();
    const before = f.counts(),
      held = f.holdNext();
    const pending = f.session.refresh({ fresh: true });
    await held.entered.promise;
    f.setFlow(true);
    f.coordinator.setActive(false);
    f.coordinator.setActive(true);
    assert.equal(f.session.isRefreshing.peek(), true);
    assert.equal(f.coordinator.queued.peek(), false);
    assert.equal(f.coordinator.running.peek(), false);
    held.release.resolve();
    assert.equal(await pending, false);
    f.setFlow(false);
    await tick();
    await tick();
    assert.equal(f.counts().authReads, before.authReads + 1);
    assert.equal(f.coordinator.queued.peek(), false);
    assert.deepEqual(f.ready, []);
  } finally {
    f.dispose();
  }
});

function membershipReads(f: ReturnType<typeof fixture>) {
  return f.calls.filter((call) => call.path === "/api/auth/organization/list").length;
}
async function settledMembership(f: ReturnType<typeof fixture>) {
  await until(
    () =>
      !f.session.pending.peek() &&
      !f.coordinator.running.peek() &&
      f.organizations.status.peek() === "ready",
  );
  await tick();
  await tick();
}

for (const wiring of ["corrected"] as const) {
  for (const owner of ["owned", "external"] as const) {
    test(`real App ${wiring} membership wiring after held ${owner} read dispatches one list request`, async () => {
      const f = fixture(undefined, wiring);
      let external: Promise<boolean> | undefined;
      try {
        await f.seed();
        const before = membershipReads(f),
          reads = f.counts().authReads,
          held = f.holdNext();
        if (owner === "owned") assert.equal(f.coordinator.requestRefresh(), true);
        else external = f.session.refresh({ fresh: true });
        await held.entered.promise;
        f.coordinator.setActive(false);
        f.coordinator.setActive(true);
        assert.equal(f.coordinator.queued.peek(), true);
        held.release.resolve();
        if (external) assert.equal(await external, false);
        await settledMembership(f);
        assert.equal(f.counts().authReads, reads + 2);
        assert.equal(membershipReads(f) - before, 1);
        assert.equal(f.organizations.activeId.peek(), "workspace");
        assert.equal(f.session.user.peek()?.id, A.id);
        assert.equal(
          f.calls.every((call) => call.method === "GET"),
          true,
        );
      } finally {
        f.dispose();
      }
    });
  }

  test(`real App ${wiring} membership wiring restores a cold null account exactly once`, async () => {
    const f = fixture(undefined, wiring);
    try {
      assert.equal(f.session.primaryUser.peek(), null);
      assert.equal(f.coordinator.requestRefresh(), true);
      await settledMembership(f);
      assert.equal(f.counts().authReads, 1);
      assert.equal(membershipReads(f), 1);
      assert.equal(f.organizations.activeId.peek(), "workspace");
      assert.equal(f.session.user.peek()?.id, A.id);
      // The coordinator captured null; App's account/status effect must work
      // independently rather than relying on an onReady callback.
      assert.deepEqual(f.ready, []);
    } finally {
      f.dispose();
    }
  });

  test(`real App ${wiring} membership wiring loads once after credential sign-in without automatic replay`, async () => {
    const f = fixture(undefined, wiring);
    try {
      await f.seed();
      assert.equal(await f.session.signOut(), true);
      const before = membershipReads(f),
        reads = f.counts().authReads;
      assert.equal(
        await f.session.signIn({ email: A.email, password: "synthetic-password" }),
        true,
      );
      await settledMembership(f);
      assert.equal(membershipReads(f) - before, 1);
      assert.equal(f.counts().authReads, reads + 1);
      assert.equal(f.calls.filter((call) => call.path === "/api/auth/sign-in/email").length, 1);
      assert.equal(f.coordinator.queued.peek(), false);
      assert.equal(f.organizations.activeId.peek(), "workspace");
    } finally {
      f.dispose();
    }
  });

  test(`real App ${wiring} membership wiring after explicit Retry dispatches one list request`, async () => {
    const f = fixture(undefined, wiring);
    try {
      await f.seed();
      const before = membershipReads(f),
        reads = f.counts().authReads;
      f.failNext();
      assert.equal(f.coordinator.requestRefresh(), true);
      await until(() => !f.coordinator.running.peek());
      await tick();
      assert.equal(f.session.status.peek(), "unavailable");
      assert.equal(membershipReads(f), before);
      assert.equal(f.coordinator.queued.peek(), false);
      assert.equal(f.counts().authReads, reads + 1);
      assert.equal(f.coordinator.requestRefresh(), true);
      await settledMembership(f);
      assert.equal(f.counts().authReads, reads + 2);
      assert.equal(membershipReads(f) - before, 1);
      assert.equal(f.organizations.activeId.peek(), "workspace");
      assert.equal(f.session.user.peek()?.id, A.id);
    } finally {
      f.dispose();
    }
  });
}
