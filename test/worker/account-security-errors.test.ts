import assert from "node:assert/strict";
import { test } from "node:test";
import { DrizzleQueryError } from "drizzle-orm";
import { Hono } from "hono";
import { apiErrorSchema } from "../../src/core/api/endpoint.ts";
import { AccountProtectionError } from "../../src/worker/account-security-error.ts";
import type { AppEnv } from "../../src/worker/env.ts";
import { createLogger, type LogFields } from "../../src/worker/observability/log.ts";
import { errorHandler, requestContext } from "../../src/worker/observability/middleware.ts";

function queryFailure(cause?: Error) {
  return new DrizzleQueryError(
    "SELECT 'synthetic-query-marker'",
    ["synthetic-binding-marker"],
    cause,
  );
}

async function handleFailure(error: Error) {
  const records: LogFields[] = [];
  const app = new Hono<AppEnv>();
  app.use(requestContext({ log: createLogger({}, { sink: (_, record) => records.push(record) }) }));
  app.onError(errorHandler);
  app.get("/controlled", () => {
    throw error;
  });
  const response = await app.request("/controlled", {}, { APP_ENV: "test" } as AppEnv["Bindings"]);
  return { response, body: apiErrorSchema.parse(await response.json()), records };
}

for (const status of [409] as const)
  test(`typed Drizzle guard refusal preserves controlled ${status} without query logging`, async () => {
    const controlled = new AccountProtectionError(
      "security_conflict",
      "Refresh before retrying.",
      status,
    );
    const { response, body, records } = await handleFailure(queryFailure(queryFailure(controlled)));
    assert.equal(response.status, status);
    assert.equal(body.error.code, controlled.code);
    assert.equal(body.error.message, controlled.message);
    assert.equal(
      records.some((record) => record.level === "error"),
      false,
    );
    assert.equal(
      records.some((record) => record.event === "http.unhandled_error"),
      false,
    );
    const recorded = JSON.stringify(records);
    assert.equal(recorded.includes("synthetic-query-marker"), false);
    assert.equal(recorded.includes("synthetic-binding-marker"), false);
  });

test("an arbitrary error cause or name-shaped wrapper cannot become a controlled refusal", async () => {
  const controlled = new AccountProtectionError("security_conflict", "Controlled refusal.", 409);
  const ordinary = new Error("Unexpected operation failure.", { cause: controlled });
  const nameShaped = Object.assign(new Error("Unexpected wrapper."), {
    name: "DrizzleQueryError",
    cause: controlled,
  });
  for (const error of [ordinary, nameShaped, queryFailure(ordinary)]) {
    const { response, body, records } = await handleFailure(error);
    assert.equal(response.status, 500);
    assert.equal(body.error.code, "internal_error");
    assert.equal(body.error.message, "Something went wrong.");
    assert.equal(records.filter((record) => record.event === "http.unhandled_error").length, 1);
  }
});

test("unrelated typed Drizzle failures stay generic 500 without exporting query or bindings", async () => {
  const { response, body, records } = await handleFailure(
    queryFailure(new Error("Database unavailable.")),
  );
  assert.equal(response.status, 500);
  assert.equal(body.error.code, "internal_error");
  const logged = records.filter((record) => record.event === "http.unhandled_error");
  assert.equal(logged.length, 1);
  assert.deepEqual(logged[0]?.error, {
    name: "DrizzleQueryError",
    message: "Database query failed.",
  });
  const recorded = JSON.stringify({ body, records });
  assert.equal(recorded.includes("synthetic-query-marker"), false);
  assert.equal(recorded.includes("synthetic-binding-marker"), false);
  assert.equal(recorded.includes("Database unavailable."), false);
});

test("typed query cause traversal terminates on a cycle and at its eight-wrapper boundary", async () => {
  const cycle = queryFailure();
  cycle.cause = cycle;
  const controlled = new AccountProtectionError("security_conflict", "Controlled refusal.", 409);
  let boundary: Error = controlled;
  for (let index = 0; index < 8; index++) boundary = queryFailure(boundary);
  const accepted = await handleFailure(boundary);
  assert.equal(accepted.response.status, 409);
  assert.equal(
    accepted.records.some((record) => record.level === "error"),
    false,
  );
  for (const error of [cycle, queryFailure(boundary)]) {
    const { response, body, records } = await handleFailure(error);
    assert.equal(response.status, 500);
    assert.equal(body.error.code, "internal_error");
    assert.equal(records.filter((record) => record.event === "http.unhandled_error").length, 1);
    assert.equal(JSON.stringify(records).includes("synthetic-binding-marker"), false);
  }
});
