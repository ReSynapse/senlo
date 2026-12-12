import assert from "node:assert/strict";
import { test } from "node:test";
import { clientRoutePattern } from "../../src/core/contracts/telemetry.ts";

test("client error routes are patterns: IDs, tokens, queries and fragments never leave the page", () => {
  assert.equal(clientRoutePattern("/"), "/");
  assert.equal(clientRoutePattern("/app/billing"), "/app/billing");
  assert.equal(clientRoutePattern("/accept-invitation/abcdefghij"), "/accept-invitation/:id");
  assert.equal(clientRoutePattern("/accept-address/Zx81kq"), "/accept-address/:id");
  assert.equal(clientRoutePattern("/book/public-id"), "/book/:id");
  assert.equal(clientRoutePattern("/reset-password?token=secret#frag"), "/reset-password");
  assert.equal(
    clientRoutePattern("/app/mail/0b0d4c8e-3f8a-4c1e-9d55-2a7d6c0f1b2a"),
    "/app/mail/:id",
  );
  assert.equal(clientRoutePattern("/someone@example.test"), "/:id");
});
