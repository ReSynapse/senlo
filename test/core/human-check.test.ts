import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createHumanCheck, withHumanCheck } from "../../src/core/models/human-check.ts";
import { PasswordRequestModel } from "../../src/core/models/password-recovery.ts";
import type { AuthPort } from "../../src/core/auth/port.ts";

test("without a site key requests go out unchanged", async () => {
  const check = createHumanCheck(signal(null));
  assert.deepEqual(await check.headers(), {});
  const request = { signal: new AbortController().signal };
  assert.equal(await withHumanCheck(check, request), request);
});

test("a submission waits for the widget, spends its single-use token and resets it", async () => {
  const check = createHumanCheck(signal("site")),
    resets: string[] = [];
  check.onReset(() => resets.push("reset"));
  const pending = check.headers();
  check.issued("token-1");
  assert.deepEqual(await pending, { "x-captcha-response": "token-1" });
  assert.equal(check.ready.value, false);
  assert.deepEqual(resets, ["reset"]);
  check.issued("token-2");
  const merged = await withHumanCheck(check, { headers: { "x-proof": "p" } });
  assert.deepEqual(merged.headers, { "x-proof": "p", "x-captcha-response": "token-2" });
});

test("expiry, failure and abort send no token; the server's refusal explains it", async () => {
  const check = createHumanCheck(signal("site"));
  check.issued("old");
  check.expired();
  const waiting = check.headers();
  check.failed("The security check didn't pass.");
  assert.deepEqual(await waiting, {});
  assert.equal(check.failure.value, "The security check didn't pass.");
  check.issued("fresh");
  assert.equal(check.failure.value, null);
  check.expired();
  const controller = new AbortController(),
    aborted = check.headers(controller.signal);
  controller.abort();
  assert.deepEqual(await aborted, {});
});

test("password reset requests carry the token the widget issued", async () => {
  const seen: (Record<string, string> | undefined)[] = [];
  const auth = {
    async requestPasswordReset(
      _email: string,
      _url: string,
      options?: { headers?: Record<string, string> },
    ) {
      seen.push(options?.headers);
    },
  } as unknown as AuthPort;
  const check = createHumanCheck(signal("site"));
  const model = new PasswordRequestModel(auth, "/reset-password", check);
  model.form.fields.email.value = "person@example.test";
  const submitted = model.form.submit();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(seen, []);
  check.issued("token");
  await submitted;
  assert.deepEqual(seen, [{ "x-captcha-response": "token" }]);
  assert.equal(model.sentTo.value, "person@example.test");
});
