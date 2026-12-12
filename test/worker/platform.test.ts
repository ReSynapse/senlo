import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Hono } from "hono";
import { z } from "zod";
import { apiErrorSchema, defineEndpoint } from "../../src/core/api/endpoint.ts";
import { getMe } from "../../src/core/contracts/session.ts";
import type { AppEnv } from "../../src/worker/env.ts";
import { createLogger } from "../../src/worker/observability/log.ts";
import { errorHandler, requestContext } from "../../src/worker/observability/middleware.ts";
import { handle } from "../../src/worker/routes/handle.ts";
import { createTestApp, denyAll } from "../support/app.ts";

describe("platform routes", () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  before(async () => {
    t = await createTestApp();
  });
  after(() => t.dispose());

  test("health reports the environment without touching bindings", async () => {
    const response = await t.request("/healthz");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: "ok",
      environment: "development",
      serviceMode: "live",
    });
    assert.equal(response.headers.get("cache-control"), "no-store");
  });

  test("unknown API routes return the standard error body", async () => {
    const response = await t.request("/api/nope");
    assert.equal(response.status, 404);
    assert.equal(apiErrorSchema.parse(await response.json()).error.code, "not_found");
  });

  test("unknown API routes are logged as unmatched, not as their path", async () => {
    t.logs.length = 0;
    await t.request("/api/nope/secret-path-value");
    const event = t.logs.find((record) => record.event === "http.request");
    assert.equal(event?.route, "unmatched");
    assert.ok(!JSON.stringify(t.logs).includes("secret-path-value"));
  });

  test("auth responses are never cacheable", async () => {
    const response = await t.request("/api/auth/list-sessions");
    assert.equal(response.headers.get("cache-control"), "no-store");
  });

  test("session reads use live D1 authority without issuing a cookie cache", async () => {
    const { cookie } = await t.signUp("cache@example.com");
    const tokenOnly = cookie
      .split("; ")
      .filter((part) => part.includes("session_token"))
      .join("; ");
    const response = await t.request("/api/me", { cookie: tokenOnly });
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.getSetCookie().some((value) => value.includes("session_data")),
      false,
      "private session authority must not be cached in a cookie",
    );
    const countSessions = () =>
      t.env.DB.prepare(
        "SELECT count(*) AS count FROM session WHERE user_id=(SELECT id FROM user WHERE email=?)",
      )
        .bind("cache@example.com")
        .first<number>("count");
    assert.equal(await countSessions(), 1);
    await t.env.DB.prepare("DELETE FROM session WHERE user_id=(SELECT id FROM user WHERE email=?)")
      .bind("cache@example.com")
      .run();
    assert.equal(await countSessions(), 0);
    assert.equal((await t.request("/api/me", { cookie })).status, 401);
  });

  test("/api/me returns only contract fields", async () => {
    const { cookie } = await t.signUp("me@example.com", "Me");
    const response = await t.request("/api/me", { cookie });
    const body = (await response.json()) as { user: Record<string, unknown> };
    // Read raw: parsing with the contract would strip any extra field we want to catch.
    assert.deepEqual(Object.keys(body.user).sort(), ["email", "emailVerified", "id", "name"]);
    getMe.response.parse(body);
  });

  test("client error reports are logged at warn as a route pattern, bounded and redacted", async () => {
    t.logs.length = 0;
    const frames = Array.from(
      { length: 30 },
      (_, index) =>
        `    at frame${index} (https://app.test/assets/index-abc.js?v=secret-query:1:${index})`,
    );
    const response = await t.request("/api/telemetry/errors", {
      method: "POST",
      body: JSON.stringify({
        platform: "web",
        name: "TypeError",
        message: `failed for someone@example.com from 203.0.113.9 with token=abc123 ${"x".repeat(1_500)}`,
        stack: ["TypeError: failed", ...frames].join("\n"),
        route: "/accept-invitation/invite-id-5813?token=secret-value",
      }),
    });
    assert.equal(response.status, 202);
    const record = t.logs.find((entry) => entry.event === "client.error");
    assert.equal(record?.level, "warn", "anonymous reports do not open Workers Issues");
    assert.equal(record?.route, "/accept-invitation/:id");
    assert.equal(record?.errorName, "TypeError");
    assert.ok(String(record?.errorMessage).startsWith("failed for"));
    assert.ok(String(record?.errorMessage).length <= 300);
    const stack = String(record?.errorStack);
    assert.ok(stack.includes("index-abc.js:1:0"), "frame positions stay for debugging");
    assert.ok(!stack.includes("frame20"), "the stack is bounded to its first frames");
    const text = JSON.stringify(record);
    for (const secret of [
      "someone@example.com",
      "203.0.113.9",
      "abc123",
      "secret-value",
      "secret-query",
      "invite-id-5813",
    ]) {
      assert.ok(!text.includes(secret), `${secret} leaked into logs`);
    }
  });
});

describe("configuration", () => {
  test("a missing or short auth secret fails closed instead of using a default", async () => {
    for (const secret of ["", "too-short"]) {
      const t = await createTestApp({ BETTER_AUTH_SECRET: secret });
      try {
        const response = await t.request("/api/auth/sign-up/email", {
          method: "POST",
          body: JSON.stringify({
            name: "x",
            email: "x@example.com",
            password: "correct-horse-battery",
          }),
        });
        assert.equal(response.status, 500);
        assert.ok(t.logs.some((record) => record.event === "http.unhandled_error"));
      } finally {
        await t.dispose();
      }
    }
  });
});

describe("rate limits", () => {
  test("auth writes and telemetry are limited per client", async () => {
    const t = await createTestApp({
      AUTH_RATE_LIMITER: denyAll(),
      TELEMETRY_RATE_LIMITER: denyAll(),
    });
    try {
      const signUp = await t.request("/api/auth/sign-up/email", {
        method: "POST",
        body: JSON.stringify({
          name: "x",
          email: "x@example.com",
          password: "correct-horse-battery",
        }),
      });
      assert.equal(signUp.status, 429);
      const report = await t.request("/api/telemetry/errors", {
        method: "POST",
        body: JSON.stringify({ platform: "web", name: "E", message: "m" }),
      });
      assert.equal(report.status, 429);
      for (const path of ["/api/auth/request-password-reset", "/api/auth/two-factor/verify-totp"]) {
        const response = await t.request(path, { method: "POST", body: "{}" });
        assert.equal(response.status, 429, `${path} should be limited`);
      }
      // Session reads are not limited.
      assert.equal((await t.request("/api/auth/get-session")).status, 200);
    } finally {
      await t.dispose();
    }
  });
});

describe("handle()", () => {
  function harness(handler: () => unknown) {
    const records: Record<string, unknown>[] = [];
    const app = new Hono<AppEnv>();
    app.use(
      requestContext({ log: createLogger({}, { sink: (_, record) => records.push(record) }) }),
    );
    app.onError(errorHandler);
    const endpoint = defineEndpoint({
      method: "GET",
      path: "/thing",
      response: z.object({ id: z.string() }),
    });
    handle(app, endpoint, handler as never);
    return { app, records };
  }
  const env = { APP_ENV: "test" } as AppEnv["Bindings"];

  test("strips fields the response contract does not list", async () => {
    const { app } = harness(() => ({ id: "1", passwordHash: "x", userId: "u" }));
    const response = await app.request("/thing", {}, env);
    assert.deepEqual(await response.json(), { id: "1" });
  });

  test("an unhandled error returns a generic 500 and logs a redacted stack", async () => {
    const { app, records } = harness(() => {
      throw new Error("db failed for user@example.com, Authorization: Bearer abc.def");
    });
    const response = await app.request("/thing", {}, env);
    assert.equal(response.status, 500);
    const body = apiErrorSchema.parse(await response.json());
    assert.equal(body.error.code, "internal_error");
    assert.ok(!JSON.stringify(body).includes("db failed"));
    const logged = records.find((record) => record.event === "http.unhandled_error");
    assert.equal(logged?.level, "error");
    const text = JSON.stringify(logged);
    assert.ok(text.includes("db failed"));
    assert.ok(!text.includes("user@example.com") && !text.includes("abc.def"));
  });
});
