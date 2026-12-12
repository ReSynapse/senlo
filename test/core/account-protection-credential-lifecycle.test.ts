import assert from "node:assert/strict";
import { test } from "node:test";
import { effect, signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import type { AuthPort } from "../../src/core/auth/port.ts";
import type { AccountSecurityStatus } from "../../src/core/contracts/account-security.ts";
import { AccountProtectionModel } from "../../src/core/models/account-protection.ts";
import { SessionModel } from "../../src/core/models/session.ts";

const account = {
  id: "synthetic-ceremony-owner",
  name: "Synthetic ceremony owner",
  email: "ceremony-owner@example.test",
  emailVerified: true,
};
const security = (state: AccountSecurityStatus["state"]): AccountSecurityStatus => ({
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
});
const enrollment = {
  enrollmentId: "d845224d-2764-4372-a12d-dde6956d735c",
  totpUri: "otpauth://totp/senlo:synthetic?secret=JBSWY3DPEHPK3PXP&issuer=senlo",
  manualKey: "JBSWY3DPEHPK3PXP",
  recoveryCodes: Array.from({ length: 8 }, (_, index) => `synthetic-offline-code-${index}`),
};
const json = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
function fixture(fetcher: typeof fetch, state: AccountSecurityStatus["state"]) {
  const auth: AuthPort = {
    getSession: async () => account,
    signIn: async () => account,
    signUp: async () => account,
    signOut: async () => {},
    requestPasswordReset: async () => {},
    resetPassword: async () => {},
    sendVerificationEmail: async () => {},
  };
  const session = new SessionModel(auth, async () => security(state));
  const api = createApiClient({ baseUrl: "https://mail.example.test", fetch: fetcher });
  const model = new AccountProtectionModel(api, session);
  return {
    session,
    model,
    dispose() {
      model[Symbol.dispose]();
      session[Symbol.dispose]();
    },
  };
}
function securityView(f: ReturnType<typeof fixture>) {
  const viewing = signal(true);
  let mounted = true;
  // A restricted screen, or an explicit replacement screen, leaves as soon as
  // the accepted session/state opens the application. Layout cleanup is sync.
  const stop = effect(() => {
    const showing = viewing.value && (f.session.needsProtection.value || f.model.replacing.value);
    if (mounted && !showing) {
      mounted = false;
      f.model.clearSecretMaterial();
    }
  });
  return { viewing, mounted: () => mounted, dispose: stop };
}

for (const ceremony of ["enrollment", "challenge", "replacement"] as const) {
  test(`accepted ${ceremony} remains usable after synchronous security-screen departure`, async () => {
    const paths: string[] = [];
    const f = fixture(
      async (url) => {
        const path = new URL(String(url)).pathname;
        paths.push(path);
        if (path.endsWith("/enrollment")) return json(enrollment);
        if (path.endsWith("/sessions")) return json({ sessions: [] });
        return json(security("assured"));
      },
      ceremony === "enrollment"
        ? "setup-required"
        : ceremony === "challenge"
          ? "challenge-required"
          : "assured",
    );
    let view: ReturnType<typeof securityView> | undefined;
    try {
      await f.session.refresh();
      if (ceremony === "replacement") assert.equal(f.model.startReplacement(), true);
      view = securityView(f);
      if (ceremony !== "challenge") {
        assert.equal(await f.model.startEnrollment(), true);
        f.model.saved.value = true;
      }
      f.model.code.value = "123456";
      if (ceremony === "challenge") await f.model.verifyFactor();
      else await f.model.confirmEnrollment();
      assert.equal(
        view.mounted(),
        false,
        "accepted assurance/replacement closes the security view",
      );
      assert.equal(f.session.status.peek(), "signed-in");
      assert.equal(f.session.user.peek()?.id, account.id);
      assert.equal(f.model.enrollment.peek(), null);
      assert.equal(f.model.code.peek(), "");
      assert.deepEqual(f.model.recoveryCodes.peek(), []);
      assert.equal(f.model.busy.peek(), false);
      assert.equal(
        f.model.needsRefresh.peek(),
        false,
        "an accepted server ceremony must not become an unknown outcome during view cleanup",
      );
      assert.equal(
        await f.model.loadSessions(),
        true,
        "the next reviewed security action remains available",
      );
      assert.equal(paths.at(-1), "/api/account-security/sessions");
      assert.equal(
        f.model.sessionsLoaded.peek(),
        true,
        "an empty list reads as loaded, not unknown",
      );
      assert.equal(
        paths.filter((path) =>
          path.endsWith(ceremony === "challenge" ? "/verify" : "/enrollment/verify"),
        ).length,
        1,
      );
    } finally {
      view?.dispose();
      f.dispose();
    }
  });
}
