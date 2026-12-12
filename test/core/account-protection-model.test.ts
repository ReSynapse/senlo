import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, createApiClient } from "../../src/core/api/client.ts";
import type { AuthPort } from "../../src/core/auth/port.ts";
import type { AccountSecurityStatus } from "../../src/core/contracts/account-security.ts";
import { AccountProtectionModel } from "../../src/core/models/account-protection.ts";
import { SessionModel } from "../../src/core/models/session.ts";
import { LoginFlowModel } from "../../src/core/models/login-flow.ts";

const identity = (id = "owner") => ({
  id,
  name: id,
  email: `${id}@example.test`,
  emailVerified: true,
});
const status = (
  state: AccountSecurityStatus["state"],
  extra: Partial<AccountSecurityStatus> = {},
): AccountSecurityStatus => ({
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
  ...extra,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => (resolve = yes));
  return { promise, resolve };
}
const json = (value: unknown, code = 200) => new Response(JSON.stringify(value), { status: code });
function fixture(fetcher: typeof fetch, initial = status("setup-required")) {
  let user = identity(),
    protection = initial;
  const auth: AuthPort = {
    getSession: async () => user,
    signIn: async () => user,
    signUp: async () => user,
    signOut: async () => {},
    requestPasswordReset: async () => {},
    resetPassword: async () => {},
    sendVerificationEmail: async () => {},
  };
  const session = new SessionModel(auth, async () => protection),
    api = createApiClient({ baseUrl: "https://mail.example.test", fetch: fetcher }),
    model = new AccountProtectionModel(api, session, undefined, "senlo://verified");
  return {
    auth,
    session,
    model,
    api,
    setProtection(value: AccountSecurityStatus) {
      protection = value;
    },
    setUser(id: string) {
      user = identity(id);
    },
    setVerified(value: boolean) {
      user = { ...user, emailVerified: value };
    },
    dispose() {
      model[Symbol.dispose]();
      session[Symbol.dispose]();
    },
  };
}
const enrollment = {
  enrollmentId: "e612431e-e3d0-45fd-a519-f95673f66770",
  totpUri: "otpauth://totp/senlo:owner?secret=JBSWY3DPEHPK3PXP&issuer=senlo",
  manualKey: "JBSWY3DPEHPK3PXP",
  recoveryCodes: Array.from({ length: 8 }, (_, n) => `recovery-code-${n}-offline`),
};

test("primary sign-in cannot start OAuth or private startup before server assurance", async () => {
  let calls = 0;
  const f = fixture(async () => {
      calls++;
      return json({});
    }),
    flow = new LoginFlowModel(f.api, f.session);
  try {
    flow.request.value = { oauthQuery: "client_id=agent&state=signed", next: "/app" };
    assert.equal(
      await flow.authenticate(
        () => f.session.signIn({ email: "owner@example.test", password: "password" }),
        "selected",
      ),
      true,
    );
    assert.equal(f.session.user.peek(), null);
    assert.equal(f.session.primaryUser.peek()?.id, "owner");
    assert.equal(f.session.status.peek(), "setup-required");
    assert.equal(calls, 0);
    assert.match(flow.takeNavigation()!.url, /^\/account-security\?next=/);
    assert.equal(await flow.resumeAfterSso(), false);
  } finally {
    flow[Symbol.dispose]();
    f.dispose();
  }
});

test("a stale status completion cannot promote a signed-out session; unavailable closes private access", async () => {
  const gate = deferred<AccountSecurityStatus>();
  const f = fixture(async () => json({}), status("assured"));
  try {
    await f.session.refresh();
    assert.equal(f.session.user.peek()?.id, "owner");
    const auth = f.auth,
      session = new SessionModel(auth, () => gate.promise);
    const pending = session.signIn({ email: "owner@example.test", password: "password" });
    await Promise.resolve();
    await session.signOut();
    gate.resolve(status("assured"));
    assert.equal(await pending, false);
    assert.equal(session.user.peek(), null);
    session[Symbol.dispose]();
    const closed = new SessionModel(auth, async () => {
      throw new ApiError(503, "unavailable", "Offline");
    });
    assert.equal(await closed.refresh(), false);
    assert.equal(closed.status.peek(), "unavailable");
    assert.equal(closed.user.peek(), null);
    closed[Symbol.dispose]();
  } finally {
    f.dispose();
  }
});

test("enrollment requires saved codes and server confirmation; a same-account recheck retains the live setup", async () => {
  const requests: unknown[] = [];
  const f = fixture(async (url, init) => {
    requests.push(init?.body ? JSON.parse(init.body as string) : null);
    return String(url).endsWith("/enrollment")
      ? json(enrollment)
      : json(status("assured", { recentUntil: "2030-01-01T00:00:00.000Z" }));
  });
  try {
    await f.session.refresh();
    await f.model.startEnrollment();
    assert.ok(
      f.model.enrollment.peek()?.manualKey === enrollment.manualKey,
      "the setup key stays in the live model only",
    );
    f.model.code.value = "123456";
    assert.equal(await f.model.confirmEnrollment(), false);
    assert.equal(requests.length, 1);
    f.setProtection(status("setup-required", { pendingEnrollment: true }));
    f.model.suspendInputs();
    await f.session.refresh();
    assert.equal(f.model.enrollment.peek()?.enrollmentId, enrollment.enrollmentId);
    f.model.saved.value = true;
    f.model.code.value = "234567";
    assert.equal(await f.model.confirmEnrollment(), true);
    assert.equal(f.session.user.peek()?.id, "owner");
    assert.equal(f.model.enrollment.peek(), null);
    assert.deepEqual(requests[1], {
      enrollmentId: enrollment.enrollmentId,
      code: "234567",
      recoverySaved: true,
    });
  } finally {
    f.dispose();
  }
});

test("account replacement discards a late secret response and clears all secret material", async () => {
  const reply = deferred<Response>(),
    f = fixture(async () => reply.promise);
  try {
    await f.session.refresh();
    const pending = f.model.startEnrollment();
    await Promise.resolve();
    f.setUser("other");
    await f.session.refresh();
    reply.resolve(json(enrollment));
    assert.equal(await pending, false);
    assert.equal(f.model.enrollment.peek(), null);
    assert.deepEqual(f.model.recoveryCodes.peek(), []);
    assert.equal(f.model.password.peek(), "");
  } finally {
    f.dispose();
  }
});

test("leaving setup aborts its request and discards a late response without an automatic retry", async () => {
  const reply = deferred<Response>(),
    sent = deferred<AbortSignal | null | undefined>();
  let requests = 0,
    requestSignal: AbortSignal | null | undefined;
  const f = fixture(async (_url, init) => {
    requests++;
    requestSignal = init?.signal;
    sent.resolve(requestSignal);
    return reply.promise;
  });
  try {
    await f.session.refresh();
    const pending = f.model.startEnrollment();
    const activeSignal = await sent.promise;
    f.model.clearSecretMaterial();
    assert.ok(activeSignal?.aborted, "screen departure cancels the outstanding ceremony");
    reply.resolve(json(enrollment));
    assert.equal(await pending, false);
    assert.equal(f.model.enrollment.peek(), null);
    assert.equal(f.model.needsRefresh.peek(), true);
    assert.equal(await f.model.startEnrollment(), false);
    assert.equal(requests, 1);
  } finally {
    f.dispose();
  }
});

test("a same-account authority revision cannot adopt an older enrollment reply", async () => {
  const reply = deferred<Response>(),
    f = fixture(async () => reply.promise);
  try {
    await f.session.refresh();
    const pending = f.model.startEnrollment();
    assert.equal(
      f.session.acceptProtection(status("setup-required"), "owner", f.session.revision.peek()),
      true,
    );
    reply.resolve(json(enrollment));
    await pending;
    assert.equal(f.model.enrollment.peek(), null);
  } finally {
    f.dispose();
  }
});

test("offline recovery opens restricted repair only and cannot promote an unexpected assured reply", async () => {
  let reply = status("recovery-required"),
    f = fixture(async () => json(reply), status("challenge-required"));
  try {
    await f.session.refresh();
    f.model.recoveryCode.value = "offline-code-123456";
    assert.equal(await f.model.recoverFactor(), true);
    assert.equal(f.session.status.peek(), "recovery-required");
    assert.equal(f.session.user.peek(), null);
    reply = status("assured");
    f.setProtection(status("challenge-required"));
    await f.session.refresh();
    f.model.recoveryCode.value = "offline-code-234567";
    assert.equal(await f.model.recoverFactor(), false);
    assert.equal(f.session.user.peek(), null);
    assert.equal(f.model.needsRefresh.peek(), true);
  } finally {
    f.dispose();
  }
});

test("an ambiguous enrollment result blocks retry until a read and never repeats setup automatically", async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    throw new Error("lost reply");
  });
  try {
    await f.session.refresh();
    assert.equal(await f.model.startEnrollment(), false);
    assert.equal(f.model.needsRefresh.peek(), true);
    assert.equal(await f.model.startEnrollment(), false);
    assert.equal(calls, 1);
    f.setProtection(status("setup-required", { pendingEnrollment: true }));
    await f.model.refresh();
    assert.equal(calls, 1);
    assert.equal(f.model.enrollment.peek(), null);
  } finally {
    f.dispose();
  }
});

test("step-up prompts once for the exact action and a session change cancels a pending prompt", async () => {
  const proofId = "4a1810c7-155b-4bd1-a41e-42fe1ddf7baf",
    seen: unknown[] = [];
  const f = fixture(async (_url, init) => {
    const value = JSON.parse(init!.body as string);
    seen.push(value);
    return value.code
      ? json({ proofId, expiresAt: "2030-01-01T00:00:00.000Z" })
      : json({ error: { code: "mfa_step_up_required", message: "Confirm" } }, 403);
  }, status("assured"));
  const target = {
    method: "POST" as const,
    path: "/api/mail-forwarding/rules?revision=2",
    bodySha256: "a".repeat(64),
  };
  try {
    await f.session.refresh();
    const pending = f.model.requestActionProof(target);
    for (let n = 0; n < 20 && !f.model.pendingAction.peek(); n++) await Promise.resolve();
    assert.deepEqual(f.model.pendingAction.peek(), target);
    f.model.actionCode.value = "123456";
    assert.equal(await f.model.confirmAction(), true);
    assert.equal(await pending, proofId);
    assert.deepEqual(seen, [target, { ...target, code: "123456" }]);
    assert.equal(f.model.actionCode.peek(), "");
    const again = f.model.requestActionProof(target),
      rejected = assert.rejects(
        again,
        (error: unknown) => error instanceof ApiError && error.code === "action_cancelled",
      );
    for (let n = 0; n < 20 && !f.model.pendingAction.peek(); n++) await Promise.resolve();
    f.session.expire();
    await rejected;
    assert.equal(f.model.pendingAction.peek(), null);
  } finally {
    f.dispose();
  }
});

test("operator recovery cannot expose an assured identity or enroll an old factor", async () => {
  let calls = 0;
  const f = fixture(
    async () => {
      calls++;
      return json(enrollment);
    },
    status("assured", { operatorRecoveryRequired: true }),
  );
  try {
    await f.session.refresh();
    assert.equal(f.session.user.peek(), null);
    assert.equal(await f.model.startEnrollment(), false);
    assert.equal(calls, 0);
  } finally {
    f.dispose();
  }
});

test("assured replacement requires fresh primary evidence and offline acknowledgment before confirmation", async () => {
  const seen: string[] = [];
  const f = fixture(
    async (url) => {
      const path = new URL(String(url)).pathname;
      seen.push(path);
      return path.endsWith("/enrollment") ? json(enrollment) : json(status("assured"));
    },
    status("assured", { primaryReady: false }),
  );
  try {
    await f.session.refresh();
    assert.equal(await f.model.startEnrollment(), false);
    assert.equal(seen.length, 0);
    assert.equal(f.model.startReplacement(), true);
    assert.equal(await f.model.startEnrollment(), false);
    assert.equal(seen.length, 0);
    f.model.password.value = "current-primary-proof";
    assert.equal(await f.model.verifyPrimary(), true);
    assert.equal(f.model.replacing.peek(), true);
    assert.equal(await f.model.startEnrollment(), true);
    assert.equal(
      f.session.status.peek(),
      "signed-in",
      "a pending replacement does not replace server assurance",
    );
    f.model.code.value = "123456";
    assert.equal(await f.model.confirmEnrollment(), false);
    assert.equal(seen.length, 2);
    f.model.saved.value = true;
    f.model.code.value = "234567";
    assert.equal(await f.model.confirmEnrollment(), true);
    assert.equal(f.model.replacing.peek(), false);
    assert.equal(f.model.enrollment.peek(), null);
    assert.deepEqual(seen, [
      "/api/account-security/primary",
      "/api/account-security/enrollment",
      "/api/account-security/enrollment/verify",
    ]);
  } finally {
    f.dispose();
  }
});

test("leaving an assured replacement clears local material without revoking the current identity", async () => {
  const f = fixture(async () => json(enrollment), status("assured"));
  try {
    await f.session.refresh();
    f.model.startReplacement();
    await f.model.startEnrollment();
    f.model.clearSecretMaterial();
    assert.equal(f.model.enrollment.peek(), null);
    assert.equal(f.model.replacing.peek(), false);
    assert.equal(f.session.user.peek()?.id, "owner");
  } finally {
    f.dispose();
  }
});

test("a restricted account can request verification without granting private authority", async () => {
  const seen: { email: string; callback: string; signal?: AbortSignal }[] = [];
  const f = fixture(async () => json({}), status("setup-required", { emailVerified: false }));
  f.setVerified(false);
  f.auth.sendVerificationEmail = async (email, callback, request) => {
    seen.push({ email, callback, signal: request?.signal });
  };
  try {
    await f.session.refresh();
    assert.equal(await f.model.sendVerification(), true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.callback, "senlo://verified");
    assert.ok(seen[0]!.signal instanceof AbortSignal);
    assert.equal(f.session.user.peek(), null);
    assert.equal(f.session.status.peek(), "setup-required");
    assert.equal(f.model.enrollment.peek(), null);
    assert.match(f.model.notice.peek(), /Verification link sent/);
  } finally {
    f.dispose();
  }
});

test("session recheck cancels an in-flight proof preflight and a newer action does not wait for its late reply", async () => {
  const first = deferred<Response>(),
    sent = deferred<AbortSignal | null | undefined>();
  let calls = 0;
  const proofId = "4a1810c7-155b-4bd1-a41e-42fe1ddf7baf";
  const f = fixture(async (_url, init) => {
    if (++calls === 1) {
      sent.resolve(init?.signal);
      return first.promise;
    }
    return json({ proofId, expiresAt: "2030-01-01T00:00:00.000Z" });
  }, status("assured"));
  const target = {
    method: "POST" as const,
    path: "/api/mail-forwarding/rules",
    bodySha256: "a".repeat(64),
  };
  try {
    await f.session.refresh();
    const old = f.model.requestActionProof(target);
    const rejected = assert.rejects(
      old,
      (error: unknown) => error instanceof Error && error.name === "AbortError",
    );
    const signal = await sent.promise;
    await f.session.refresh();
    assert.ok(signal?.aborted);
    assert.equal(await f.model.requestActionProof(target), proofId);
    first.resolve(json({ proofId, expiresAt: "2030-01-01T00:00:00.000Z" }));
    await rejected;
    assert.equal(calls, 2);
    assert.equal(f.model.pendingAction.peek(), null);
  } finally {
    f.dispose();
  }
});

test("an ungranted recovery session cannot enroll or verify its old authenticator", async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    return json(enrollment);
  }, status("recovery-required"));
  try {
    await f.session.refresh();
    assert.equal(f.session.user.peek(), null);
    assert.equal(f.model.canEnroll.peek(), false);
    assert.equal(await f.model.startEnrollment(), false);
    f.model.code.value = "123456";
    assert.equal(await f.model.verifyFactor(), false);
    assert.equal(f.model.code.peek(), "");
    assert.equal(
      calls,
      0,
      "neither setup nor old-factor verification starts without repair authority",
    );
  } finally {
    f.dispose();
  }
});

test("fresh primary can restore a live repair grant without consuming another offline code", async () => {
  const paths: string[] = [];
  const f = fixture(
    async (url) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      return path.endsWith("/primary")
        ? json(status("recovery-required", { repairReady: true }))
        : json(enrollment);
    },
    status("recovery-required", { primaryReady: false }),
  );
  try {
    await f.session.refresh();
    assert.equal(f.model.canEnroll.peek(), false);
    assert.equal(await f.model.startEnrollment(), false);
    f.model.password.value = "synthetic-primary-password";
    assert.equal(await f.model.verifyPrimary(), true);
    assert.equal(f.session.protection.peek()?.repairReady, true);
    assert.equal(f.model.canEnroll.peek(), true);
    assert.equal(await f.model.startEnrollment(), true);
    assert.deepEqual(paths, ["/api/account-security/primary", "/api/account-security/enrollment"]);
    assert.equal(f.model.enrollment.peek()?.enrollmentId, enrollment.enrollmentId);
    assert.equal(
      f.session.user.peek(),
      null,
      "granted setup remains restricted until confirmation",
    );
  } finally {
    f.dispose();
  }
});

test("grant loss fences both a late repair setup reply and confirmation of retained setup", async () => {
  const late = deferred<Response>();
  let calls = 0;
  const f = fixture(
    async () => {
      calls++;
      return late.promise;
    },
    status("recovery-required", { repairReady: true }),
  );
  try {
    await f.session.refresh();
    const pending = f.model.startEnrollment();
    assert.equal(
      f.session.acceptProtection(status("recovery-required"), "owner", f.session.revision.peek()),
      true,
    );
    late.resolve(json(enrollment));
    await pending;
    assert.equal(f.model.enrollment.peek(), null);
    assert.equal(f.model.canEnroll.peek(), false);
    f.model.enrollment.value = enrollment;
    f.model.saved.value = true;
    f.model.code.value = "234567";
    assert.equal(await f.model.confirmEnrollment(), false);
    assert.equal(await f.model.startEnrollment(), false);
    assert.equal(calls, 1, "stale repair authority cannot send a confirmation or restart");
    assert.equal(f.session.user.peek(), null);
  } finally {
    f.dispose();
  }
});
