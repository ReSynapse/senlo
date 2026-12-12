import assert from "node:assert/strict";
import { test } from "node:test";
import { resetAppHandoff } from "../../src/core/models/password-recovery.ts";

test("a reset link hands its token only to the app's own reset screen", () => {
  assert.equal(resetAppHandoff("senlo://reset-password", "senlo", false), "senlo://reset-password");
  for (const value of [
    null,
    "",
    "not a url",
    // Schemes a blocklist would miss: any app could register them.
    "intent://reset-password",
    "ms-settings://reset-password",
    "evil://reset-password",
    "senlo2://reset-password",
    // The right scheme, the wrong screen or extra parts.
    "senlo://evil/reset-password",
    "senlo://not-reset-password",
    "senlo://reset-password/",
    "senlo://reset-password?x=1",
    "senlo://reset-password#x",
    "senlo://user@reset-password",
    "SENLO://reset-password",
    "https://attacker.example/reset-password",
    "javascript://reset-password",
    // Expo Go only in development.
    "exp://192.168.1.2:8081/--/reset-password",
  ])
    assert.equal(resetAppHandoff(value, "senlo", false), null, String(value));
  assert.equal(resetAppHandoff("senlo://reset-password", undefined, false), null);
  assert.equal(resetAppHandoff("senlo://reset-password", "", false), null);
});

test("development admits only Expo Go's exact reset screen", () => {
  assert.equal(
    resetAppHandoff("exp://192.168.1.2:8081/--/reset-password", "senlo", true),
    "exp://192.168.1.2:8081/--/reset-password",
  );
  for (const value of [
    "exp://192.168.1.2:8081/--/verified",
    "exp://192.168.1.2:8081/--/reset-password?x=1",
    "exp://user:pw@192.168.1.2:8081/--/reset-password",
    "exps://192.168.1.2:8081/--/reset-password",
    "evil://x/--/reset-password",
  ])
    assert.equal(resetAppHandoff(value, "senlo", true), null, value);
});
