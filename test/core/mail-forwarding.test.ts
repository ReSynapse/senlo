import assert from "node:assert/strict";
import { test } from "node:test";
import { forwardConditionsSchema } from "../../src/core/contracts/mail-forwarding.ts";
import {
  matchesForwardConditions,
  canRetryForwardDelivery,
  canResolveForwardDelivery,
} from "../../src/core/mail-forwarding.ts";

const message = {
  from: "Alice <alice@example.test>",
  to: "Sales@business.test",
  subject: "Réunion: Invoice 123",
  text: "Please review the signed PDF attachment.",
};
test("forwarding conditions use case-insensitive AND substrings across the actual from/to/subject/body fields", () => {
  assert.equal(matchesForwardConditions(forwardConditionsSchema.parse({}), message), true);
  const conditions = forwardConditionsSchema.parse({
    fromContains: " ALICE@EXAMPLE.TEST ",
    toContains: "sales@",
    subjectContains: "RÉUNION",
    bodyContains: "SIGNED pdf",
  });
  assert.equal(matchesForwardConditions(conditions, message), true);
  for (const key of ["fromContains", "toContains", "subjectContains", "bodyContains"] as const)
    assert.equal(matchesForwardConditions({ ...conditions, [key]: "unmatched" }, message), false);
  assert.equal(
    matchesForwardConditions(
      forwardConditionsSchema.parse({ subjectContains: "signed PDF" }),
      message,
    ),
    false,
  );
  assert.equal(
    matchesForwardConditions(
      forwardConditionsSchema.parse({ bodyContains: "Invoice 123" }),
      message,
    ),
    false,
  );
  assert.equal(
    matchesForwardConditions(forwardConditionsSchema.parse({ fromContains: ".*" }), message),
    false,
  );
});
test("safe retry and unknown resolution gates distinguish provider rejection from ambiguous delivery", () => {
  assert.equal(
    canRetryForwardDelivery({ state: "failed", attempts: 4, reason: "storage_unavailable" }),
    true,
  );
  assert.equal(
    canRetryForwardDelivery({ state: "failed", attempts: 5, reason: "storage_unavailable" }),
    false,
  );
  for (const reason of [
    "provider_unknown",
    "provider_invalid",
    "content_too_large",
    "provider_suppressed",
    "attempts_exhausted",
    null,
  ])
    assert.equal(canRetryForwardDelivery({ state: "failed", attempts: 1, reason }), false);
  assert.equal(
    canRetryForwardDelivery({ state: "unknown", attempts: 1, reason: "storage_unavailable" }),
    false,
  );
  assert.equal(canResolveForwardDelivery({ state: "unknown" }), true);
  assert.equal(canResolveForwardDelivery({ state: "failed" }), false);
});
