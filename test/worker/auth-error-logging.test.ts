import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { createTestApp } from "../support/app.ts";

test("expected Better Auth denials neither log errors nor print to the console", async (t) => {
  const app = await createTestApp();
  t.after(() => app.dispose());
  const printed = [mock.method(console, "error"), mock.method(console, "warn")];
  t.after(() => printed.forEach((spy) => spy.mock.restore()));

  const response = await app.request("/api/auth/update-user", {
    method: "POST",
    body: JSON.stringify({ name: "x" }),
  });

  assert.equal(response.status, 401);
  assert.deepEqual(
    app.logs.filter((record) => record.level === "error"),
    [],
  );
  assert.deepEqual(
    printed.map((spy) => spy.mock.callCount()),
    [0, 0],
  );
  assert.ok(app.logs.some((record) => record.event === "http.request" && record.status === 401));
});

test("Better Auth log messages keep their wording, not the URLs or domains they interpolate", async (t) => {
  const app = await createTestApp();
  t.after(() => app.dispose());
  const printed = [mock.method(console, "error"), mock.method(console, "warn")];
  t.after(() => printed.forEach((spy) => spy.mock.restore()));
  const host = "canary-redirect-5813.example";

  const response = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    body: JSON.stringify({
      email: "nobody@example.test",
      password: "correct-horse-battery",
      callbackURL: `https://${host}/after`,
    }),
  });

  assert.equal(response.status, 403);
  const record = app.logs.find((entry) => entry.event === "auth.internal");
  assert.equal(record?.message, "Invalid callbackURL: [url]");
  assert.ok(!JSON.stringify(app.logs).includes(host), "the rejected URL leaked into logs");
  assert.deepEqual(
    printed.map((spy) => spy.mock.callCount()),
    [0, 0],
  );
});
