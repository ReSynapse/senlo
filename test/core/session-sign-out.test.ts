import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuthPort } from "../../src/core/auth/port.ts";
import { SessionModel } from "../../src/core/models/session.ts";
import { createBrowserEventCreationStore } from "../../src/core/event-creation-storage.ts";

function auth(signOut: AuthPort["signOut"] = async () => {}): AuthPort {
  return {
    getSession: async () => null,
    signOut,
    signIn: async () => {
      throw new Error("Unexpected sign-in");
    },
    signUp: async () => {
      throw new Error("Unexpected sign-up");
    },
    requestPasswordReset: async () => {},
    resetPassword: async () => {},
    sendVerificationEmail: async () => {},
  };
}

/** A sessionStorage stand-in shared by the web recovery stores. */
function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    get length() {
      return items.size;
    },
    key: (index: number) => [...items.keys()][index] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    clear: () => items.clear(),
  };
}

test("every sign-out path clears draft and send-intent recovery once the server ends the session", async () => {
  const storage = memoryStorage();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true });
  try {
    const { draftRecovery } = await import("../../src/web/lib/draft-recovery.ts");
    const { sendIntentRecovery } = await import("../../src/web/lib/send-intent-recovery.ts");
    draftRecovery.write("user:org", '{"subject":"Private draft"}');
    sendIntentRecovery.write("user:org", "[]");
    storage.setItem("senlo:unrelated", "kept");
    let fail = true;
    const session = new SessionModel(
      auth(async () => {
        if (fail) throw new Error("offline");
      }),
      undefined,
      [draftRecovery, sendIntentRecovery],
    );
    // A failed sign-out keeps the session and its recovery for a retry.
    assert.equal(await session.signOut(), false);
    assert.equal(storage.items.size, 3);
    fail = false;
    // Settings and account pages call session.signOut() directly.
    assert.equal(await session.signOut(), true);
    assert.deepEqual([...storage.items.keys()], ["senlo:unrelated"]);
  } finally {
    if (previous) Object.defineProperty(globalThis, "sessionStorage", previous);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});

test("an unavailable recovery store never blocks sign-out", async () => {
  let cleared = 0;
  const session = new SessionModel(auth(), undefined, [
    {
      clear() {
        throw new Error("storage unavailable");
      },
    },
    { clear: () => void cleared++ },
    {},
  ]);
  assert.equal(await session.signOut(), true);
  assert.equal(cleared, 1);
  assert.equal(session.status.value, "signed-out");
});

test("sign-out, a revoked session and deletion clear event saves; a 401 keeps them", async () => {
  const local = memoryStorage(),
    events = createBrowserEventCreationStore(local);
  const own = JSON.stringify(["user-1", "org-a"]),
    pending = "00000000-0000-4000-8000-000000000001";
  const user = { id: "user-1", name: "One", email: "one@example.test", emailVerified: true };
  for (const end of ["signOut", "rejected", "signed-out", "deleted"] as const) {
    local.clear();
    events.write(own, pending, "planted-private-event");
    local.setItem("theme", "dark");
    const session = new SessionModel({ ...auth(), getSession: async () => user }, undefined, [
      events,
    ]);
    assert.equal(await session.refresh(), true);
    assert.equal(session.status.value, "signed-in");
    if (end === "signOut") assert.equal(await session.signOut(), true);
    else session.expire(end);
    assert.equal(session.status.value, "signed-out");
    // A rejected (timed-out) session keeps the unresolved save for the next sign-in.
    assert.equal(events.list(own).length, end === "rejected" ? 1 : 0, end);
    assert.equal(
      [...local.items.values()].some((value) => value.includes("planted-private")),
      end === "rejected",
      end,
    );
    assert.equal(local.getItem("theme"), "dark");
    session[Symbol.dispose]();
  }
});
